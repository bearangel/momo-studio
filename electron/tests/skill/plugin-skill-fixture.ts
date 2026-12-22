// electron/tests/skill/plugin-skill-fixture.ts
//
// 共享夹具：「dev 源插件提供技能 <slug>」的种子（listAllPluginSkills 的真实扫描链）。
//
// 归档安装核把「插件已提供同名技能」统一拦在三个入口（技能包安装通道设计 2026-12-22 §6.1
// 落盘第 2 步），zip 上传、Git 导入、agent 的 install_skill 三个入口的测试都要先种一个插件技能
// 才能触发它。此前 tests/skill/git-import.test.ts 与 tests/skill/upload-zip.test.ts 各内联了一份
// 逐字相同的实现（Task 2 评审的 Minor），Task 4 再要用就抽到这里——三处从同一个 import 取。
//
// pluginsRoot 一律传测试临时目录下的目录（如 `<tmpRoot>/plugins`），不碰真实用户目录。
import fs from 'node:fs';
import path from 'node:path';
import { upsertPlugin } from '../../src/main/plugin/registry';

/**
 * 种一个提供技能 <slug> 的 dev 源插件：在 `<pluginsRoot>/<pluginId>/` 下落一个插件目录
 * （`skills/<slug>/SKILL.md` + `momo-plugin.json`，`components.skills` 指向 `./skills`），
 * 并在插件登记表写一行 active 的 dev 源插件——listAllPluginSkills 据此扫到这个技能。
 */
export function seedPluginSkill(pluginsRoot: string, pluginId: string, slug: string): void {
  const root = path.join(pluginsRoot, pluginId);
  fs.mkdirSync(path.join(root, 'skills', slug), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'skills', slug, 'SKILL.md'),
    `---\nname: ${slug}\ndescription: 插件技能\n---\n`,
  );
  const manifest = JSON.stringify({
    id: pluginId, name: pluginId, version: '1.0.0', description: '',
    components: { skills: './skills' },
  });
  fs.writeFileSync(path.join(root, 'momo-plugin.json'), manifest);
  upsertPlugin({
    id: pluginId, version: '1.0.0', manifestJson: manifest, state: 'active',
    source: 'dev', sourcePath: root, installedAt: new Date().toISOString(),
  });
}
