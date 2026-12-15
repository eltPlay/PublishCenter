// 一次性导出脚本：wiki.v1.db -> 产物库/文档/RepoWiki/  (只读源库)
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const SRC = 'C:/Users/user/.qoder-cn/qoder-knowledge/knowledge-PublishCenter-9fcf5982d4bd4124/wiki/wiki.v1.db';
const OUT = path.join(__dirname, '..', '..', '产物库', '文档', 'RepoWiki');

const db = new DatabaseSync(SRC, { readOnly: true });
const rows = db.prepare('select id,parent_id,ordinal,title,content,meta,updated_at from section order by ordinal').all();

const sanitize = s => s.replace(/[<>:"/\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim();
const byParent = new Map();
for (const r of rows) {
  if (!byParent.has(r.parent_id)) byParent.set(r.parent_id, []);
  byParent.get(r.parent_id).push(r);
}
for (const list of byParent.values()) list.sort((a, b) => a.ordinal - b.ordinal);

const tops = byParent.get('') || [];
if (tops.length !== 7 || rows.length !== 37) throw new Error(`unexpected tree: tops=${tops.length} rows=${rows.length}`);

fs.mkdirSync(OUT, { recursive: true });
let fileCount = 0;
const treeLines = [];
for (let i = 0; i < tops.length; i++) {
  const t = tops[i];
  const num = String(i + 1).padStart(2, '0');
  const folder = path.join(OUT, `${num}-${sanitize(t.title)}`);
  fs.mkdirSync(folder, { recursive: true });
  const fname = `${num}-${sanitize(t.title)}.md`;
  fs.writeFileSync(path.join(folder, fname), t.content, 'utf8');
  fileCount++;
  treeLines.push(`- [${num}-${sanitize(t.title)}/${fname}](<${num}-${sanitize(t.title)}/${fname}>)`);
  const kids = byParent.get(t.id) || [];
  for (let j = 0; j < kids.length; j++) {
    const k = kids[j];
    const knum = `${num}-${String(j + 1).padStart(2, '0')}`;
    const kfile = `${knum}-${sanitize(k.title)}.md`;
    fs.writeFileSync(path.join(folder, kfile), k.content, 'utf8');
    fileCount++;
    treeLines.push(`  - [${knum}-${sanitize(k.title)}](<${num}-${sanitize(t.title)}/${kfile}>)`);
  }
}
// 校验子级引用完整性：确保没有孤儿节点
const ids = new Set(rows.map(r => r.id));
const orphans = rows.filter(r => r.parent_id && !ids.has(r.parent_id));
if (orphans.length) throw new Error('orphan pages: ' + orphans.map(o => o.title).join(', '));

const metaSample = rows.map(r => r.meta).filter(m => m && m !== '{}');
fs.writeFileSync(path.join(OUT, 'README.md'), `# Repo Wiki 导出

- 生成时间：${new Date().toISOString()}
- 来源库（只读导出，未修改库内容）：\`C:/Users/user\.qoder-cn\qoder-knowledge\knowledge-PublishCenter-9fcf5982d4bd4124\wiki\wiki.v1.db\`（SQLite，\`section\` 表，snapshot \`6235cb83-bb56-4bf7-bd6f-768a7ac53a71\`）
- 页数：7 个顶级页 + 30 个子页 = 37 页，每页一个 \`.md\`（页面正文逐字导出，未改写事实）
- 目录结构：每个顶级页一个文件夹，内含该顶级页自身（\`NN-标题.md\`）与其子页（\`NN-MM-标题.md\`）

## 页面树

${treeLines.join('\n')}

## 重新生成方式

用 Qoder 的 Repo Wiki 面板重新生成后，再跑导出脚本：

\`\`\`powershell
runtime\node\node.exe publish-pipeline\scripts\export_repowiki.js
\`\`\`

导出脚本正本 \`publish-pipeline/scripts/export_repowiki.js\`（只读打开源库，按 \`section\` 表的 \`parent_id\`/\`ordinal\` 重建树）。
`, 'utf8');
console.log('files written:', fileCount, '+ README.md');
console.log('non-empty meta rows:', metaSample.length);
db.dispose?.(); 
