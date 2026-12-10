// The hidden github-devops skill (v0.1.16) and when it is preloaded. Never in a static system
// prompt (tier-prompts.ts adds 0 tokens): the orchestrator and reviewer get it in their user
// message for a DevOps/GitHub mission, and a worker in its turn-1 task context for a DevOps/GitHub
// task, where measure-task counts its exact bytes and tokens into the ADMIT receipt.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { stripLineRange } from '../shared/schemas'
import { PLUGIN_ROOT } from './support'

export const GITHUB_DEVOPS_PATH = join(PLUGIN_ROOT, 'skills', 'github-devops', 'SKILL.md')
/** The breakdown spec of the skill's piece in a worker's measurement. */
export const GITHUB_DEVOPS_SPEC = '(github-devops)'

/** A SKILL.md body (frontmatter dropped) as one tagged block ending in a newline. */
export function githubDevopsBlock(skillMd: string): string {
  const body = skillMd.replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '').trim()
  return `<github-devops>\n${body}\n</github-devops>\n`
}

/** Read once at load: identical bytes in measure-task and in the worker message. */
export const GITHUB_DEVOPS = githubDevopsBlock(readFileSync(GITHUB_DEVOPS_PATH, 'utf8'))

const DEVOPS_GOAL = /\b(?:github actions?|workflows?|ci\/cd|ci|continuous integration|pipelines?|rulesets?|branch protection|merge queues?|releases?|release pipeline|dependabot|codeowners|deploy(?:s|ment|ments)?|docker(?:file)?|containers?|helm|goreleaser)\b/i

/** Whether one repo path is DevOps / GitHub surface. */
export function isDevOpsPath(spec: string): boolean {
  const path = stripLineRange(spec).replace(/\\/g, '/').replace(/^\.\//, '')
  const base = path.split('/').pop() ?? ''
  if (path === '.github' || path.startsWith('.github/')) return true
  if (/^(?:Dockerfile|Containerfile)/.test(base) || /\.(?:dockerfile|containerfile)$/i.test(base)) return true
  if (/compose.*\.ya?ml$/i.test(base)) return true
  if (base === 'Makefile' || base === 'GNUmakefile' || base.startsWith('.goreleaser') || /^action\.ya?ml$/.test(base) || base === 'CODEOWNERS') return true
  if (/^scripts\/(?:.+\/)?[^/]*$/.test(path) && /merge|deploy|release|(?:^|[-_.])ci(?:[-_.]|$)/i.test(base)) return true
  return false
}

/** A DevOps / GitHub scope: any such path, or an explicit Actions/CI/ruleset/release/deploy goal. */
export function isDevOpsOrGitHubScope(paths: readonly string[], goal = ''): boolean {
  return paths.some(isDevOpsPath) || DEVOPS_GOAL.test(goal)
}

/** The worker's turn-1 block for a task's manifest paths ('' when the task is not DevOps). */
export function devopsBlockForTask(task: { edit_targets: readonly string[]; read_only_refs: readonly string[] }): string {
  return isDevOpsOrGitHubScope([...task.edit_targets, ...task.read_only_refs]) ? GITHUB_DEVOPS : ''
}
