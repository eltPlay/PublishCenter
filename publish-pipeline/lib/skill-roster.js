/**
 * lib/skill-roster.js —— 「AGENTS.md 现役清单段」的唯一实现（0925 抽出来）
 *
 * 为什么单独成文件：这条判据同时被两处消费——`check_doc_refs.js` 的 C3（仓内 skill 是否登记）与
 * `check_skill_roster.js` 的 R2（同一件事的登记层）。0922 元规则「同一事实写在多处时必须有唯一实现」，
 * 抄两份必然像 HARD_BYTES 那次一样漂开（selfcheck 与 test-rule-guard 曾各留一份 92 KB / 88 KB）。
 *
 * 判据本身（两道坑都是 0925 实测踩到的，改之前先读）：
 *   ① **不能拿全文子串当登记**：`AGENTS.md.includes(名)` 会把「以*未登记*身份被点名」的 skill 判成已登记
 *      —— 实测 `recover-gitignored-archive` 正是这样混过 C3 的。
 *   ② **不能只按「含 skill 归档约定」取第一条命中行**：AGENTS.md 的别名表里「发布管线与创作」那一行
 *      同时含「skill 归档约定」与「现役」却不含名单；抢先命中它会把 51 个字的别名残骸当清单正本，
 *      9 条 skill 全误报漏登记。
 *   ⇒ 取「含 skill 归档约定 且带名单引导语 `现役（`／`现役：`」那一行，从引导语切到下一个句号为止。
 */

const ROSTER_LINE_HINT = 'skill 归档约定';
const ROSTER_LEAD_RE = /现役[（(：:]/;

/** 「那一行」的谓词本体：含 skill 归档约定 且带名单引导语。找不到返回 null。 */
function rosterLineOf(text) {
  if (!text) return null;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.includes(ROSTER_LINE_HINT)) continue;
    if (ROSTER_LEAD_RE.test(line)) return line;
  }
  return null;
}

/** 这段文本里有没有那一行——搬册判据（rule-checks.movableSections）与下面的切段共用同一个谓词，别各写一份 */
function containsRosterLine(text) {
  return rosterLineOf(text) !== null;
}

/** 从 AGENTS.md 全文里切出现役清单段；切不出＝登记正本不可解析，返回 null */
function agentsRosterSegment(agentsText) {
  const line = rosterLineOf(agentsText);
  if (!line) return null;
  const m = line.match(ROSTER_LEAD_RE);
  const rest = line.slice(m.index);
  const stop = rest.indexOf('。');
  return stop < 0 ? rest : rest.slice(0, stop);
}

/** 该 skill 名是否真登记在现役清单段里 */
function isRegisteredInRoster(agentsText, name) {
  const seg = agentsRosterSegment(agentsText);
  return seg ? seg.includes(name) : false;
}

module.exports = { agentsRosterSegment, containsRosterLine, rosterLineOf, isRegisteredInRoster, ROSTER_LINE_HINT };
