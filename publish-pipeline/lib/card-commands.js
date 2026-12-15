#!/usr/bin/env node
/**
 * lib/card-commands.js —— 口径卡／AGENTS 的命令引用解析（唯一实现，1103）
 *
 * 首发实现＝check_book_toc.js 的卡内命令失真闸门；1103 起 check_doc_refs.js 的
 * 「AGENTS 命令引用体检」与它共用本模块——AGENTS.md「同一事实写在多处时必须有一处
 * 机器断言」：解析判据抄两份必漂，抽出来各引一份。
 *
 * 判据三件事（改动必须两侧一起复标定）：
 *   ① 抽取：反引号内「像脚本路径的词」；一条反引号串里含 flags 时取**最后一个**路径词
 *     （如 `runtime\python\python.exe 工具脚本\x.py --check` → 只验 x.py）；
 *   ② 跳过：含 <…> 或 YYYYMMDD 的词＝占位符（如 tidy_YYYYMMDD.log、<客户>.json 不验）；
 *   ③ 解析序＝根相对 → publish-pipeline/scripts → publish-pipeline → 工具脚本 →
 *      auth-manager(含 lib) → lib；全 miss 后末招＝按**末尾两段**浅层递归
 *      （references/media-plan.json 这类埋在 .workbuddy/skills 下的正本这样找到）。
 *
 * 用法：const { missingCommands } = require('../lib/card-commands');
 *       const miss = missingCommands(wsRoot, lines);   // lines＝要体检的文本行数组
 */
'use strict';
const fs = require('fs');
const path = require('path');

const CARD_CMD_WORD = /^[^\s`'\"<>()]+\.(?:py|js|ps1|bat|json)$/;
const CARD_CMD_SKIP = /[<>]|YYYYMMDD/;
// 解析顺序＝读者会去找的位置：根相对 → scripts → publish-pipeline → 工具脚本 → auth-manager(含 lib) → lib。
const CMD_SEARCH_DIRS = ['', 'publish-pipeline/scripts', 'publish-pipeline', '工具脚本',
  'publish-pipeline/auth-manager', 'publish-pipeline/auth-manager/lib', 'publish-pipeline/lib'];

/** lines 里反引号引用、但在 root 下按解析序找不到的脚本词（去重后返回） */
function missingCommands(root, lines) {
  const misses = [];
  const shallowFind = (tail) => {
    const want = tail.split(path.sep).join('/');
    const stack = [root];
    let seen = 0;
    while (stack.length && seen++ < 200000) {
      const d = stack.pop();
      let ents;
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'node_modules' && e.name !== '.git' && e.name !== '_archive') stack.push(p);
        } else if (p.replace(/\\/g, '/').endsWith(want)) return true;
      }
    }
    return false;
  };
  for (const line of lines) {
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const words = m[1].split(/\s+/).filter((w) => CARD_CMD_WORD.test(w) && !CARD_CMD_SKIP.test(w));
      if (!words.length) continue;
      const token = words[words.length - 1].replace(/\//g, path.sep);
      if (CMD_SEARCH_DIRS.some((d) => fs.existsSync(path.join(root, d, token)))) continue;
      const tail = token.split(path.sep).slice(-2).join(path.sep);
      if (tail.includes(path.sep) && shallowFind(tail)) continue;
      misses.push(token);
    }
  }
  return [...new Set(misses)];
}

module.exports = { missingCommands, CARD_CMD_WORD, CARD_CMD_SKIP, CMD_SEARCH_DIRS };
