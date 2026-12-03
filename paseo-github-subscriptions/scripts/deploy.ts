/**
 * 部署开发自动化插件的一个实例。
 *
 *   node --experimental-strip-types scripts/deploy.ts --role main|provider|compat --ref <标签或提交> \
 *     [--target <部署目录>] [--install] [--reload] [--host <守护进程>] [--paseo <paseo 命令路径>] [--keep-backups <数量>] [--change-role] [--resume-interrupted] [--dry-run]
 *
 * 步骤：
 * 1. 从 `--ref` 用 git archive 导出 paseo-github-subscriptions 到临时目录；
 * 2. 写角色文件 shared/instance.ts 和 .deployment.json，安装运行依赖；
 * 3. 重载时记下旧实例和新实例托管的 Provider 中正在运行的会话，直接部署。
 *    重载后等它们的 Provider 重新可用，给被打断的会话各发一次继续消息，
 *    确定没送达的重发一次，结果未知的不重发，读回并输出每个会话的发送和确认结果；
 * 4. 旧目录改名为 `<目录>.prev-<时间>`，新目录放到位，并按修改时间从新到旧只保留最近 N 份旧备份（默认 3，可用 `--keep-backups` 或 `PASEO_DEPLOY_KEEP_BACKUPS` 配置；删除失败只记警告）；
 * 5. `--install`：插件未安装时安装到这个目录；`--reload`：重载插件并检查状态。
 *
 * 默认目录：main → ~/.paseo/local-plugins/github-subscriptions；provider → ~/.paseo/local-plugins/dev-automation-providers。
 * 插件状态目录（~/.paseo/github-subscriptions）不动。不重启 Paseo。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDeployArgs, assertRoleChange, classifySendError, classifySendOutput, describeAgent, describeAttempts, pluginIdFor, postActivationSteps, recheckBeforeReload, providersHostedBy, prunePreviousBackups, readRoleFile, resumeInterruptedAgents, roleFileContent, runningTurns, RESUME_OUTCOME_TEXT, type AgentRow, type DeployOptions, type ProviderRow, type ResumeResult } from './deploy-lib.ts';
import { checkScheduleHost } from './check-schedule-workspaces.ts';
import { checkTemporaryCheckout } from './deploy-checkout.ts';

const PLUGIN_DIRECTORY = 'paseo-github-subscriptions';

function run(command: string, args: string[], cwd?: string, timeout?: number): string {
  return execFileSync(command, args, { cwd, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function paseo(options: DeployOptions, args: string[], timeout?: number): string {
  return run(options.paseo, [...args, ...(options.host ? ['--host', options.host] : [])], undefined, timeout);
}

function listAgents(options: DeployOptions): AgentRow[] {
  return JSON.parse(paseo(options, ['agent', 'ls', '-g', '--background', '--json'])) as AgentRow[];
}

/**
 * 重载后让被打断的会话继续：等 Provider 重新可用再发。确定没送达的重发一次，结果未知的不重发。
 * 日志只记会话、结果和报错的第一行，不记消息内容。
 */
async function resumeAfterReload(options: DeployOptions, recorded: AgentRow[], pluginRunning: boolean, providersBefore: ProviderRow[]): Promise<ResumeResult[]> {
  if (!pluginRunning) return recorded.map(agent => ({ agent, outcome: 'skipped' as const }));
  return resumeInterruptedAgents(recorded, {
    listAgents: async () => listAgents(options),
    listProviders: async () => JSON.parse(paseo(options, ['provider', 'ls', '--json'])) as ProviderRow[],
    send: async (agentId, prompt) => {
      try { return { result: classifySendOutput(agentId, paseo(options, ['agent', 'send', agentId, '--prompt', prompt, '--behavior', 'queue', '--no-wait', '--json'])) }; }
      catch (error) {
        const attempt = classifySendError((error as { stderr?: string }).stderr);
        console.error(`给 ${agentId} 发送继续消息出错，${attempt.result === 'not-sent' ? '确定没送达' : '结果未知'}：${attempt.reason}`);
        return attempt;
      }
    },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  }, undefined, providersBefore);
}

function reportResume(results: ResumeResult[]) {
  if (!results.length) return;
  console.log(`重载前在运行的 ${results.length} 个会话：`);
  for (const { agent, outcome, attempts } of results) {
    const detail = describeAttempts(attempts);
    console.log(`- ${describeAgent(agent)}：${RESUME_OUTCOME_TEXT[outcome]}${detail ? `。发送记录：${detail}` : ''}`);
  }
  if (results.some(result => !['resumed', 'still-running', 'finished-before-reload'].includes(result.outcome))) {
    console.error('有会话没有确认恢复，请按上面的结果人工查看。');
    if (!process.exitCode) process.exitCode = 3;
  }
}

function installedRole(target: string) {
  const file = join(target, 'shared', 'instance.ts');
  return readRoleFile(existsSync(file) ? readFileSync(file, 'utf8') : null);
}

async function main() {
  const options = parseDeployArgs(process.argv.slice(2), homedir(), process.env);
  const repo = run('git', ['rev-parse', '--show-toplevel'], dirname(fileURLToPath(import.meta.url))).trim();
  const commit = run('git', ['rev-parse', '--verify', `${options.ref}^{commit}`], repo).trim();
  const pluginId = pluginIdFor(options.role);
  const previousRole = existsSync(options.target) ? installedRole(options.target) : null;
  if (existsSync(options.target)) assertRoleChange(previousRole, options.role, options.changeRole);
  const hosted = [...new Set([...(existsSync(options.target) ? providersHostedBy(previousRole) : []), ...providersHostedBy(options.role)])];
  console.log(`部署 ${pluginId}（角色 ${options.role}）：${options.ref} → ${commit.slice(0, 12)}，目录 ${options.target}`);
  console.log(`需要检查运行中轮次的 Provider：${hosted.length ? hosted.join('、') : '无'}`);
  if (options.dryRun) {
    if (options.resumeInterrupted && hosted.length) {
      try {
        const busy = runningTurns(listAgents(options), hosted);
        console.log(`重载后要发继续消息的候选会话（现在在运行）：${busy.length ? '' : '无'}`);
        for (const agent of busy) console.log(`- ${describeAgent(agent)}`);
        if (busy.length) console.log('部署时去掉 --dry-run，加 --reload 直接重载。脚本会尝试恢复被打断的会话。');
      } catch {
        console.warn('试运行未能读取候选会话。请核对 Paseo 命令和守护进程连接。');
      }
    }
    console.log('试运行：不导出、不替换、不重载、不发消息。');
    return;
  }

  try {
    await deploy(options, repo, commit, hosted);
  } finally {
    checkTemporaryCheckout(repo, options, args => paseo(options, args, 10_000));
  }
}

async function deploy(options: DeployOptions, repo: string, commit: string, hosted: string[]) {
  const pluginId = pluginIdFor(options.role);
  let recorded: AgentRow[] = [];
  let finished: AgentRow[] = [];
  let providersBefore: ProviderRow[] = [];
  if (options.reload && hosted.length) {
    const busy = runningTurns(listAgents(options), hosted);
    if (busy.length) {
      recorded = busy;
      console.log(`记下 ${busy.length} 个正在运行的会话，重载后让被打断的会话继续：`);
      for (const agent of busy) console.log(`- ${describeAgent(agent)}`);
    }
  }

  const work = mkdtempSync(join(tmpdir(), 'dev-automation-deploy-'));
  const staging = `${options.target}.staging-${Date.now()}`;
  try {
    const archive = join(work, 'plugin.tar');
    run('git', ['archive', '--format=tar', '-o', archive, commit, PLUGIN_DIRECTORY], repo);
    run('mkdir', ['-p', staging]);
    run('tar', ['-xf', archive, '-C', staging, '--strip-components=1']);
    writeFileSync(join(staging, 'shared', 'instance.ts'), roleFileContent(options.role));
    writeFileSync(join(staging, '.deployment.json'), `${JSON.stringify({ pluginId, role: options.role, ref: options.ref, commit, deployedAt: new Date().toISOString() }, null, 2)}\n`);
    console.log('安装运行依赖……');
    run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], staging);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (existsSync(options.target)) {
    const previous = `${options.target}.prev-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    renameSync(options.target, previous);
    console.log(`旧版本保留在 ${previous}`);
  }
  renameSync(staging, options.target);
  console.log(`已放到 ${options.target}`);
  const pruned = prunePreviousBackups(options.target, options.keepBackups);
  for (const warning of pruned.warnings) console.warn(`警告：${warning}`);
  if (pruned.removed.length) console.log(`已清理 ${pruned.removed.length} 份旧备份，保留最近 ${pruned.kept.length} 份`);

  const listed = () => (JSON.parse(paseo(options, ['plugin', 'ls', '--json'])) as { id: string; path: string; status: string }[]).find(plugin => plugin.id === pluginId);
  if (options.install || options.reload) {
    const current = listed();
    let activated = false;
    if (!current) {
      if (!options.install) { console.log(`${pluginId} 尚未安装。安装命令：${options.paseo} plugin install ${options.target} --id ${pluginId}`); return; }
      paseo(options, ['plugin', 'install', options.target, '--id', pluginId]);
      activated = true;
    } else if (current.path !== options.target) {
      console.log(`${pluginId} 当前安装在 ${current.path}，不是本次部署目录。改装需要先 remove 再 install，请人工确认后执行。`);
      return;
    } else if (options.reload) {
      if (options.resumeInterrupted && hosted.length) {
        // 安装依赖要一段时间。重载前再读一次：这期间自己结束本轮的会话不发消息，新开始运行的会话也记下。
        let current: AgentRow[] | null = null;
        try { current = listAgents(options); }
        catch (error) { console.warn(`警告：重载前再次读取会话失败，沿用第一次记下的会话：${error instanceof Error ? error.message.split('\n')[0] : String(error)}`); }
        if (current) {
          ({ recorded, finished } = recheckBeforeReload(recorded, current, hosted));
          if (recorded.length || finished.length) console.log(`重载前再次读回：${recorded.length} 个会话仍在运行，${finished.length} 个已自己结束本轮。`);
        }
      }
      // 记下重载前各 Provider 的状态：重载后只要求 Provider 回到这个状态，见 providerReady。
      if (recorded.length) {
        try { providersBefore = JSON.parse(paseo(options, ['provider', 'ls', '--json'])) as ProviderRow[]; }
        catch (error) { console.warn(`警告：重载前读取 Provider 列表失败，重载后只认 available：${error instanceof Error ? error.message.split('\n')[0] : String(error)}`); }
      }
      try { paseo(options, ['plugin', 'reload', pluginId]); }
      catch (error) {
        if (recorded.length) {
          console.error('重载命令出错。下面的会话可能已被打断，没有发继续消息，请人工查看：');
          for (const agent of recorded) console.error(`- ${describeAgent(agent)}`);
        }
        throw error;
      }
      activated = true;
    }
    const after = listed();
    const pluginRunning = after?.status === 'running';
    console.log(`${pluginId} 状态：${after?.status ?? '未找到'}`);
    if (!pluginRunning) process.exitCode = 1;
    for (const step of postActivationSteps({ activated, pluginRunning, role: options.role, tracked: recorded.length + finished.length })) {
      if (step === 'resume') {
        const finishedResults = finished.map(agent => ({ agent, outcome: 'finished-before-reload' as const }));
        reportResume([...finishedResults, ...await resumeAfterReload(options, recorded, pluginRunning, providersBefore)]);
      } else {
        console.log('文件已部署并加载，开始验收定时任务工作区模块。');
        await checkScheduleHost(options.host);
        console.log('定时任务工作区模块已运行；其他机器需要分别部署并验收。');
      }
    }
    if (pluginRunning && !activated) console.log('文件已部署但未重载，未核对新版本模块。');
  } else {
    console.log(`未重载。生效需要：${options.paseo} plugin reload ${pluginId}${options.host ? ` --host ${options.host}` : ''}`);
  }
}

try { await main(); }
catch (error) { console.error(`部署失败：${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
