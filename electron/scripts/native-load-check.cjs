// electron/scripts/native-load-check.cjs
//
// 原生模块加载自检：由**目标运行时**（ELECTRON_RUN_AS_NODE=1 的 Electron 可执行文件）直接
// 运行，逐个加载三个原生 / 原生型依赖并做最小动作，恒输出一行 JSON、正常退出（退出码恒为 0），
// 由调用方（scripts/package-mac.mjs 的打包前预检与门禁 G5）解析判定成败。
//
// 调用契约：
//   <Electron 可执行文件> native-load-check.cjs <root>   （环境变量 ELECTRON_RUN_AS_NODE=1）
//   root = electron 包目录（打包前预检，从 node_modules 加载）
//        或打包产物的 app.asar 路径（门禁 G5，从 asar 内加载）
// 输出：
//   成功 { sqlite: { v, a }, keytarLoaded: true, jiebaCut: [...], abi, electron, arch }
//   失败 { error: '<消息>' }
//
// 检查项：
//   1) better-sqlite3：内存库建表写入哨兵值 42 再读回（真实读写，判定模块按 42 校验）
//   2) keytar：只加载模块并确认 API 形状——**绝不调用任何函数**，
//      一旦调用就会碰真实钥匙串（测试夹具写进用户真实库的教训）
//   3) @node-rs/jieba：Jieba.withDict(dict).cut('远程 MCP 会话恢复', true)，
//      与生产代码 electron/src/main/storage/memories/tokenize.ts 同一调用

const path = require('node:path');

// 字段形状 = package-mac-core.mjs 判定（judgeNativeCheck）与任务 1 夹具 NATIVE_OK 约定的形状
const result = {
  sqlite: null,
  keytarLoaded: false,
  jiebaCut: [],
  abi: process.versions.modules,
  electron: process.versions.electron,
  arch: process.arch,
};

try {
  const rootArg = process.argv[2];
  if (!rootArg) {
    throw new Error(
      '用法：<Electron 可执行文件> native-load-check.cjs <root>（root = electron 包目录或打包产物的 app.asar 路径）',
    );
  }
  const root = path.resolve(rootArg);

  // 1) better-sqlite3：真实构造内存库，写入哨兵值 42 再读回
  const Database = require(path.join(root, 'node_modules', 'better-sqlite3'));
  const db = new Database(':memory:');
  db.exec('create table t(a integer); insert into t values (42)');
  result.sqlite = db.prepare('select sqlite_version() v, (select a from t) a').get();
  db.close();

  // 2) keytar：只加载，不调用任何函数；读属性确认 API 形状（不碰真实钥匙串）
  const keytar = require(path.join(root, 'node_modules', 'keytar'));
  result.keytarLoaded = typeof keytar.getPassword === 'function';

  // 3) @node-rs/jieba：与生产 tokenize.ts 同一调用（2.x 不再导出顶层 cut()）
  const { Jieba } = require(path.join(root, 'node_modules', '@node-rs', 'jieba'));
  const dictModule = require(path.join(root, 'node_modules', '@node-rs', 'jieba', 'dict'));
  const dict = dictModule.dict ?? dictModule.default;
  result.jiebaCut = Jieba.withDict(dict).cut('远程 MCP 会话恢复', true);

  console.log(JSON.stringify(result));
} catch (e) {
  console.log(JSON.stringify({ error: e.message }));
}
