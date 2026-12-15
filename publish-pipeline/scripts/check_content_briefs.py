# -*- coding: utf-8 -*-
"""媒体创作说明书（content-briefs.json）的结构与取值校验。

用途：
  python publish-pipeline/scripts/check_content_briefs.py --selftest
  python publish-pipeline/scripts/check_content_briefs.py --enterprise 示例企业F --media 生活好物官（搜狐号） --channel pool

只读配置文件，不改文章或发布计划。媒体 override 先于企业频道默认；未命中时明确报 UNKNOWN，
避免定时班把别的企业/别的媒体要求套过去。
"""
import argparse
import copy
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CFG_PATH = ROOT / "references" / "content-briefs.json"
REQUIRED_ENTERPRISES = ["示例企业A", "示例企业B", "示例企业D", "示例企业F", "示例企业E", "示例企业C"]
REQUIRED_CHANNEL_KEYS = ["format", "avoid"]
REQUIRED_BRIEF_KEYS = ["topics", "title", "proof", "avoid"]


def load():
    return json.loads(CFG_PATH.read_text(encoding="utf-8"))


def platform_rules():
    return json.loads((ROOT / "rules" / "platform-rules.json").read_text(encoding="utf-8"))


def platform_keys():
    """平台 key 正本＝rules/platform-rules.json 的 platforms；不在这里抄第二份名单。"""
    return list((platform_rules().get("platforms") or {}).keys())


def ai_label_text():
    """标准 AI 标识行原文正本＝rules/platform-rules.json md2batch.ai_label.text（现口径下只用于反查/取证）。"""
    return ((platform_rules().get("md2batch") or {}).get("ai_label") or {}).get("text") or ""


def ai_label_in_body():
    """正文是否该出现标准 AI 标识行（legacy 回退口；1214 现行 mode=optional，不走本函数）。"""
    return bool(((platform_rules().get("md2batch") or {}).get("ai_label") or {}).get("in_body", True))


def ai_label_mode():
    """AI 标识现行模式（正本＝platform-rules.json md2batch.ai_label.mode）。

    1214 用户最终口径＝optional：不是必填——简报写不写标准行都行；写了必须逐字一致。
    旧值 legacy 仍按 in_body 两向判据走（回退口）。
    """
    return str(((platform_rules().get("md2batch") or {}).get("ai_label") or {}).get("mode") or "legacy")


def norm(s):
    return "".join(str(s or "").split()).replace("（", "(").replace("）", ")")


def validate(cfg):
    errors = []
    for ent in REQUIRED_ENTERPRISES:
        brief = (cfg.get("enterprises") or {}).get(ent)
        if not brief:
            errors.append("缺企业创作简报：" + ent)
            continue
        for channel in ["geo", "selfMedia", "officialSite", "shunqi"]:
            item = brief.get(channel)
            if not item:
                errors.append("%s 缺频道 %s" % (ent, channel))
                continue
            for key in REQUIRED_BRIEF_KEYS:
                if key not in item:
                    errors.append("%s/%s 缺字段 %s" % (ent, channel, key))
            if not item.get("topics"):
                errors.append("%s/%s topics 为空" % (ent, channel))
            if not item.get("proof"):
                errors.append("%s/%s proof 为空" % (ent, channel))
            # 1211 创作模式硬化：知乎族低广告档必须写进简报（写稿侧按媒体查得到），防被误删后只能靠建单口拦。
            if ent == "示例企业F" and channel == "selfMedia":
                fn = item.get("familyNotes") or {}
                note = str(fn.get("知乎", "") if isinstance(fn, dict) else "")
                if u"知乎" not in note or u"低广告" not in note:
                    errors.append("示例企业F/selfMedia 缺 familyNotes.知乎 低广告档创作指令（1211 创作模式硬化）")
    # 1202：平台层（15 个适配器）必须是全集；少一个＝写稿时取不到该平台简报。
    keys = platform_keys()
    pbs = cfg.get("platformBriefs") or {}
    for key in keys:
        if key not in pbs:
            errors.append("platformBriefs 缺平台：" + key)
            continue
        item = pbs[key] or {}
        for k in ["title", "format", "avoid"]:
            if not item.get(k):
                errors.append("platformBriefs/%s 缺字段 %s" % (key, k))
        status = item.get("status")
        if status and status not in ("active", "paused", "dormant", "disabled"):
            errors.append("platformBriefs/%s status 非法：%r" % (key, status))
        want_label = ai_label_text()
        mode = ai_label_mode()
        if not want_label:
            errors.append("platform-rules.json 缺 md2batch.ai_label.text（AI 标识行原文，反查正文用）")
        elif mode == "optional":
            # 1214：AI 标识不是必填——简报可空；若写了必须逐字一致（写稿侧据此识别/复用）
            if item.get("aiLabel") and item.get("aiLabel") != want_label:
                errors.append("platformBriefs/%s aiLabel 与 platform-rules.json md2batch.ai_label.text 不一致" % key)
        elif ai_label_in_body():
            if item.get("aiLabel") != want_label:
                errors.append("platformBriefs/%s aiLabel 与 platform-rules.json md2batch.ai_label.text 不一致" % key)
        elif item.get("aiLabel"):
            # 1203 口径（legacy）：正文不加这行，只在平台有勾选项时后台勾选 ⇒ 简报里也不许再发这句话，
            #   否则写稿侧按简报照抄，官网/平台正文又长出这句（示例企业F 1203 就是这么上的线）。
            errors.append("platformBriefs/%s aiLabel 仍写着正文标准行——1203 起正文不加（platform-rules.json md2batch.ai_label.in_body=false）" % key)
    for key in pbs:
        if key not in keys:
            errors.append("platformBriefs 多出未登记平台：%s（平台清单正本＝platform-rules.json）" % key)
    for ent, brief in (cfg.get("enterprises") or {}).items():
        for key, item in (brief.get("platformOverrides") or {}).items():
            if key not in keys:
                errors.append("%s/platformOverrides 指向未登记平台：%s" % (ent, key))
            if not isinstance(item, dict) or not item:
                errors.append("%s/platformOverrides/%s 必须是非空对象" % (ent, key))

    for ent, rows in (cfg.get("mediaOverrides") or {}).items():
        if ent not in REQUIRED_ENTERPRISES:
            errors.append("override 指向未登记企业：" + ent)
        for key, item in (rows or {}).items():
            if ":" not in key:
                errors.append("%s/%s 缺 channel:media 前缀" % (ent, key))
            if not item.get("topic"):
                errors.append("%s/%s 缺 topic" % (ent, key))
            if not item.get("angles"):
                errors.append("%s/%s angles 为空" % (ent, key))
            if not item.get("format"):
                errors.append("%s/%s format 为空" % (ent, key))
    return errors


def resolve(cfg, enterprise, media, channel, platform=None):
    ent = (cfg.get("enterprises") or {}).get(enterprise)
    if not ent:
        return None, "UNKNOWN_ENTERPRISE " + enterprise
    base_key = "geo" if channel == "pool" else channel
    channel_brief = ent.get(base_key)
    if not channel_brief:
        return None, "UNKNOWN_CHANNEL " + enterprise + "/" + channel
    override = ((cfg.get("mediaOverrides") or {}).get(enterprise) or {})
    hit = None
    for key, value in override.items():
        if norm(key) == norm(channel + ":" + media):
            hit = value
            break
    result = {"enterprise": enterprise, "media": media, "channel": channel,
              "base": channel_brief, "override": hit}
    # 1211：family 级创作档位提示（如知乎族低广告档）——按 media-plan 条目的 family/noContact 命中后带上，
    # 让写稿侧按媒体查简报时就拿到档位指令，不必等人肉传 --level。
    try:
        mp = json.loads((ROOT / ".." / ".workbuddy" / "skills" / "geo-article-publish" /
                         "references" / "media-plan.json").read_text(encoding="utf-8"))
        ent_mp = (mp.get(enterprise) or {})
        fam = None
        for sec in ("pool", "selfMedia"):
            for it in ent_mp.get(sec) or []:
                if isinstance(it, dict) and norm(it.get("m")) == norm(media):
                    fam = it.get("family") or (u"知乎" if it.get("noContact") else None)
                    break
            if fam:
                break
        fn = (channel_brief or {}).get("familyNotes") or {}
        if fam and norm(fam) in {norm(k) for k in fn}:
            result["familyNote"] = {fam: fn[fam]}
    except Exception:
        pass  # family note 是增强提示，读不到 media-plan 不影响主简报解析
    if platform:
        pbase = (cfg.get("platformBriefs") or {}).get(platform)
        if not pbase:
            return None, "UNKNOWN_PLATFORM " + platform
        pover = (ent.get("platformOverrides") or {}).get(platform)
        result["platform"] = {"name": platform, "base": pbase, "override": pover}
    return result, None

def selftest(cfg):
    errors = validate(cfg)
    if errors:
        return errors
    checks = [
        ("示例企业F", "生活好物官（搜狐号）", "pool", "q2", True),
        ("示例企业F", "搜狐健康客户端", "pool", "faq", True),
        ("示例企业F", "中国经济新闻网（经济号）", "selfMedia", "evidence", True),
        ("示例企业A", "列举网(可指定地区)", "pool", None, False),
        ("示例企业E", "中国品牌网", "pool", None, False),
    ]
    for ent, media, channel, topic, has_override in checks:
        brief, err = resolve(cfg, ent, media, channel)
        if err:
            errors.append(err)
            continue
        got = (brief.get("override") or {}).get("topic")
        if topic and got != topic:
            errors.append("%s/%s 应 override topic=%s，实得 %r" % (ent, media, topic, got))
        if bool(brief.get("override")) != has_override:
            errors.append("%s/%s override 状态错误：%r" % (ent, media, brief.get("override")))
    # 1211 创作模式：知乎号按媒体查简报要带回低广告档提示，非知乎号不得误带。
    brief, err = resolve(cfg, u"示例企业F", u"消费新视界", u"selfMedia")
    if err or u"低广告档" not in str((brief.get("familyNote") or {})):
        errors.append(u"知乎族 familyNote 未命中（消费新视界应带回低广告档提示）")
    brief, err = resolve(cfg, u"示例企业F", u"中国经济新闻网（经济号）", u"selfMedia")
    if err or u"知乎" in (brief.get("familyNote") or {}):
        errors.append(u"非知乎族误带知乎 familyNote（中国经济新闻网不应命中低广告档）")
    # 1202：平台层逐平台可取；企业 override 优先
    for key in platform_keys():
        brief, err = resolve(cfg, "示例企业A", "", "geo", platform=key)
        if err:
            errors.append("平台层解析失败 %s：%s" % (key, err))
        elif not (brief.get("platform") or {}).get("base"):
            errors.append("平台层解析为空：%s" % key)
        elif ai_label_mode() == "optional":
            # 1214：AI 标识不是必填——简报可空；若写了必须逐字一致
            if ((brief.get("platform") or {}).get("base") or {}).get("aiLabel") not in (None, "", ai_label_text()):
                errors.append("平台层 aiLabel 写了但未逐字同步（1214 optional）：%s" % key)
        elif ai_label_in_body() and ((brief.get("platform") or {}).get("base") or {}).get("aiLabel") != ai_label_text():
            errors.append("平台层 aiLabel 未同步：%s" % key)
        elif not ai_label_in_body() and ((brief.get("platform") or {}).get("base") or {}).get("aiLabel"):
            errors.append("平台层 aiLabel 仍是正文标准行（1203 起正文不加）：%s" % key)
    # 1214：AI 标识不是必填——简报写不写都行；写了必须逐字一致（正反两向都要能红）
    if ai_label_mode() == "optional":
        c_ok = copy.deepcopy(cfg)
        c_ok["platformBriefs"]["douyin"]["aiLabel"] = ai_label_text()
        if validate(c_ok):
            errors.append("1214 optional：简报写标准 aiLabel 应放行，实得 " + str(validate(c_ok)[:1]))
        c_bad = copy.deepcopy(cfg)
        c_bad["platformBriefs"]["douyin"]["aiLabel"] = "说明：随便写的另一句"
        if not any("aiLabel" in e for e in validate(c_bad)):
            errors.append("1214 optional：简报写错 aiLabel 应判不一致")
    brief, err = resolve(cfg, "示例企业D", "", "shunqi", platform="weixin")
    if err or not ((brief.get("platform") or {}).get("override") or {}).get("cta"):
        errors.append("示例企业D/weixin 企业平台 override 未命中")
    brief, err = resolve(cfg, "示例企业E", "", "shunqi", platform="shunqi")
    if err or "platform-rules" not in ((brief.get("platform") or {}).get("override") or {}).get("title", ""):
        errors.append("示例企业E/顺企 企业平台 override 未命中")
    return errors


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--enterprise")
    ap.add_argument("--media")
    ap.add_argument("--channel", choices=["pool", "selfMedia", "geo", "officialSite", "shunqi"])
    ap.add_argument("--platform", help="平台 key（可选；与 --enterprise 同用，返回平台层简报）")
    args = ap.parse_args()
    cfg = load()
    if args.selftest:
        errors = selftest(cfg)
        if errors:
            print("FAIL")
            for e in errors:
                print(" -", e)
            return 1
        print(f"PASS content-briefs：{len(cfg['enterprises'])} 家企业×四频道齐备；{len(platform_keys())} 个平台简报齐备；媒体/平台 override 精确命中")
        return 0
    if args.platform or args.enterprise or args.media or args.channel:
        if not args.enterprise:
            print("--platform 需要同时给 --enterprise")
            return 2
        if args.platform:
            brief, err = resolve(cfg, args.enterprise, args.media or "", args.channel or "geo", args.platform)
        else:
            if not (args.media and args.channel):
                print("--enterprise/--media/--channel 要一起给（或用 --platform）")
                return 2
            brief, err = resolve(cfg, args.enterprise, args.media, args.channel)
        if err:
            print(err)
            return 1
        print(json.dumps(brief, ensure_ascii=False, indent=2))
        return 0
    errors = validate(cfg)
    if errors:
        print("FAIL")
        for e in errors:
            print(" -", e)
        return 1
    print("PASS content-briefs.json 结构完整")
    return 0


if __name__ == "__main__":
    sys.exit(main())
