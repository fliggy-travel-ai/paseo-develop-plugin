import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { DeployOptions } from './deploy-lib.ts';

const projectsSchema = z.array(z.object({ projectId: z.string().min(1), path: z.string(), name: z.string() }));
const workspacesSchema = z.array(z.object({ workspaceId: z.string().min(1), cwd: z.string(), project: z.string() }));

function canonical(path: string) {
  try { return realpathSync(path); }
  catch { return resolve(path); }
}

function contains(directory: string, path: string) {
  const child = relative(directory, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`);
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function checkTemporaryCheckout(repo: string, options: Pick<DeployOptions, 'host' | 'paseo'>, read: (args: string[]) => string) {
  const checkout = canonical(repo);
  if (![tmpdir(), '/tmp'].map(canonical).some(root => root !== checkout && contains(root, checkout))) return;

  try {
    const projects = projectsSchema.parse(JSON.parse(read(['project', 'ls', '--json'])));
    const workspaces = workspacesSchema.parse(JSON.parse(read(['workspace', 'ls', '--background', '--json'])));
    const inCheckout = (path: string) => isAbsolute(path) && contains(checkout, canonical(path));
    const matchingProjects = projects.filter(row => inCheckout(row.path));
    const matchingWorkspaces = workspaces.filter(row => inCheckout(row.cwd));
    const command = (args: string[]) => [options.paseo, ...args].map(shellQuote).join(' ')
      + (options.host ? ' --host "$PASEO_DEPLOY_HOST"' : '');
    if (options.host && (matchingProjects.length || matchingWorkspaces.length)) {
      console.warn('执行清理命令前，将 PASEO_DEPLOY_HOST 设为本次部署的目标守护进程地址。');
    }
    for (const workspace of matchingWorkspaces) {
      console.warn(`临时检出中有 Paseo 工作区。确认后归档：${command(['workspace', 'archive', workspace.workspaceId])}`);
    }
    for (const project of matchingProjects) {
      // CLI 的工作区列表只提供项目名称。名称相同的外部工作区也保留给人工核对。
      if (workspaces.some(row => row.project === project.name && !inCheckout(row.cwd))) {
        console.warn('临时检出已注册为 Paseo 项目，但有同名项目的工作区位于检出目录之外。请在 Paseo 核对项目归属。');
        continue;
      }
      console.warn(`临时检出已注册为 Paseo 项目。确认项目及其工作区可以删除后执行：${command(['project', 'delete', project.projectId])}`);
    }
  } catch {
    console.warn('无法核对临时检出的 Paseo 注册情况。请用 paseo project ls 和 paseo workspace ls --background 查看。');
  }
}
