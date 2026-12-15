// 子进程探针：在新的进程环境里跑一次解释器发现，把结果打成 JSON。
// 为什么单独一个文件：findBash() 的结果是进程内缓存的，同一进程里改 WB_BASH 不会被重新发现
// —— 要验「env 覆盖优先级」必须换个进程。offline.test.mjs 用 spawn(process.execPath, […]) 调它。
import { findBash } from "../index.ts"

const found = findBash()
process.stdout.write(JSON.stringify(found ? { exe: found.exe, why: found.why } : null))
