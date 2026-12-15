# -*- coding: utf-8 -*-
"""1113 弱关联图防线回归（示例企业A B-217 事故夹具）。

三道实测留下的结论（都是「先试后否」的证据链，别改回收紧交集判据）：
  · 槽位级（图×所在小节）：74/57 误报——配图是整篇示意、不是单节示意 ⇒ 否。
  · 逐图零交集（图×整篇 ctx）：37/57 误报——图库＝场景库，「销售晨会×知识库文」是
    合法氛围图，零交集会杀光氛围图 ⇒ 否。
  · 正解＝泛词（「内容」「系统」不算主题分）＋业态桶补「营销运营/影视制作」两桶
    （场内外之分交给跨业态门，check_draft_spec.py import 复用不抄词表）。
跑法：runtime\\python\\python.exe -X utf8 publish-pipeline\\scripts\\test_weak_tags_1113.py
"""
import io
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

import md2batch as M

fails = []
def case(name, cond):
    print((u"OK  " if cond else u"FAIL") + " " + name)
    if not cond:
        fails.append(name)

meta_bad = {
    "title": u"内容专员离职，交接纸上只写了一页东西",
    "enterprise": u"示例企业A",
    "keywords": u"内容运营交接,口径台账,问句清单,巡检节奏",
}
body_bad = (u"# 内容专员离职，交接纸上只写了一页东西\n\n"
            u"## 一页纸上其实藏着三样机制\n\n那张交接纸我后来见过照片，就三栏。\n\n"
            u"<!--IMG0-->\n\n示意图：GEO 内容风格自定义与品牌调性功能页示意。\n\n"
            u"## 为什么「靠人」的内容运营一定会断\n\n所有判断都沉淀在个人习惯里。\n\n"
            u"<!--IMG1-->\n\n示意图：从素材到短视频的内容生产流程页示意。\n\n"
            u"## 我们给客户做 GEO 系统时，把这三栏做成了模块\n\n问句清单，落在监测问题库里。\n\n"
            u"## 交接的本质：信息住在哪\n\n他后来没急着招人，先把那页纸上的三栏分别迁进了公司的在线文档。\n")

# 1) 事故复现：B-217（tags 短视频/拍摄 ⇒ 影视制作桶）× 内容运营文 ⇒ 跨业态判红
imgs_bad = [u"GEO图片28.png", u"GEO图片29.png", u"_AI生成/B-217-短视频拍摄现场-01.jpg"]
errs = M.check_images_topic(meta_bad, imgs_bad, "weixin", body_bad)
case(u"1 事故复现：B-217×内容运营文 跨业态判红",
     any(u"B-217" in str(e[1]) and u"跨业态" in e[2] for e in errs))

# 2) 修好版本：A-05（知识库/GEO ⇒ 营销运营桶，与文同桶）⇒ 全绿
imgs_ok = [u"GEO图片28.png", u"GEO图片29.png", u"_AI生成/A-05-企业知识库书架概念.jpg"]
errs2 = M.check_images_topic(meta_bad, imgs_ok, "weixin", body_bad)
case(u"2 修好版本判绿（A-05×同篇）", not errs2)

# 3) 场内氛围图不误杀：真实三图组合里 A-001-销售晨会（整词不入桶、同批有贴题图）⇒ 绿
errs3 = M.check_images_topic(meta_bad, [u"_AI生成/A-001-销售晨会-01.jpg", u"_AI生成/A-05-企业知识库书架概念.jpg", u"GEO图片28.png"], "weixin", body_bad)
case(u"3 合法氛围图（销售晨会×知识库文，三图组合）判绿", not any(u"A-001" in str(e[1]) for e in errs3))

# 4) 正文真讲短视频 ⇒ B-217 同桶判绿
meta_v = {u"title": u"短视频素材怎么批量打标", u"enterprise": u"示例企业A", u"keywords": u"短视频,素材管理"}
body_v = u"# 短视频素材怎么批量打标\n\n## 拍摄现场的归档习惯\n\n拍摄现场每天产出几十条素材。\n"
errs4 = M.check_images_topic(meta_v, [u"_AI生成/B-217-短视频拍摄现场-01.jpg"], "weixin", body_v)
case(u"4 短视频文×B-217 判绿（同桶不误杀）", not errs4)

# 5) 泛词：「内容」「系统」不计主题分
sc, topic, hits = M._img_score({"tags": [u"内容", u"系统"]}, u"隔振系统的三种做法", u"内容运营", u"内容专员维护口径台账", {})
case(u"5 「内容」「系统」计入泛词不算主题分", topic == 0 and sc > 0)

# 6) Node 侧同步：泛词＋两桶
js = io.open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib", "image-match.js"), encoding="utf-8").read()
case(u"6 Node 侧泛词与桶同步（营销词并入办公桶＋影视制作桶）", u"'内容', '系统'" in js and u"'内容运营'" in js and u'影视制作' in js and u"['营销运营'" not in js)

# 7) 示例企业D业态稿不受新桶影响：医美图×医美文（原桶照旧）
meta_ld = {u"title": u"深圳企业医美机构院感要求下的装修怎么排", u"enterprise": u"示例企业D", u"keywords": u"医美,院感"}
body_ld = u"# 标题\n\n## 二、压差与送排风\n\n医美空间的洁净诊疗室要求。\n"
errs7 = M.check_images_topic(meta_ld, [u"示例企业D配图46-专属-医美洁净诊疗室.jpg"], "sohu", body_ld)
case(u"7 示例企业D医美图×医美文判绿（旧桶不受扰动）", not any(u"跨业态" in e[2] for e in errs7))

print(u"结果：%d/%d 通过" % (7 - len(fails), 7))
sys.exit(1 if fails else 0)
