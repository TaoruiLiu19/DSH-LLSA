import { z } from 'zod'

const heading = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}]+$/u)
const maxRulesPerFile = 8
const ArtifactRule = z.object({
  path: z.string(),
  requiredHeadings: z.array(heading).min(1).max(maxRulesPerFile).optional(),
  sectionLimits: z.array(z.object({ heading, maxChars: z.number().int().min(1).max(20000) }).strict())
    .min(1).max(maxRulesPerFile).optional(),
  minHttpLinks: z.number().int().min(1).max(32).optional(),
}).strict().refine(rule => rule.requiredHeadings || rule.sectionLimits || rule.minHttpLinks, 'Declare at least one structural check')

export const ArtifactChecks = z.array(ArtifactRule).min(1).max(12).refine(files =>
  new Set(files.map(file => file.path)).size === files.length, 'Use one check configuration per output')
export type ArtifactCheckRule = z.infer<typeof ArtifactRule>

export interface ArtifactCheckIssue {
  path: string
  code: 'missing_file' | 'invalid_text' | 'missing_heading' | 'duplicate_heading' | 'section_too_long' | 'too_few_links'
  heading?: string
  actual?: number
  expected?: number
}

function markdownOutline(text: string) {
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u)
  const outline: { line: number; level: number; title: string }[] = []
  const visible: string[] = []
  let fence: string | undefined
  for (const [line, value] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(value)
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined
      continue
    }
    if (marker) { fence = marker[1]; continue }
    visible.push(value)
    const match = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/u.exec(value)
    if (match) outline.push({
      line, level: match[1]!.length, title: match[2]!.replace(/[ \t]+#+$/u, '').trim().normalize('NFC'),
    })
  }
  return { lines, outline, visible }
}

function distinctHttpLinks(text: string): number {
  const links = new Set<string>()
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'()[\]\x60]+/gu)) {
    try {
      const url = new URL(match[0].replace(/[.,;:!?。，、；！？]+$/u, ''))
      if (url.hostname && !url.username && !url.password) links.add(url.href)
    } catch { continue }
  }
  return links.size
}

export function checkArtifactStructure(text: string, rule: ArtifactCheckRule): ArtifactCheckIssue[] {
  const issues: ArtifactCheckIssue[] = []
  const { path } = rule
  const { lines, outline, visible } = markdownOutline(text)
  const required = new Set([...(rule.requiredHeadings ?? []), ...(rule.sectionLimits ?? []).map(item => item.heading)])
  for (const heading of required) {
    if (!outline.some(row => row.title === heading.normalize('NFC'))) issues.push({ path, code: 'missing_heading', heading })
  }
  for (const limit of rule.sectionLimits ?? []) {
    const matches = outline.filter(row => row.title === limit.heading.normalize('NFC'))
    if (matches.length > 1) issues.push({ path, code: 'duplicate_heading', heading: limit.heading })
    if (matches.length !== 1) continue
    const match = matches[0]!
    const end = outline.find(row => row.line > match.line && row.level <= match.level)?.line
    const actual = [...lines.slice(match.line + 1, end).join('\n').trim()].length
    if (actual > limit.maxChars) issues.push({
      path, code: 'section_too_long', heading: limit.heading, actual, expected: limit.maxChars,
    })
  }
  if (rule.minHttpLinks) {
    const actual = distinctHttpLinks(visible.join('\n'))
    if (actual < rule.minHttpLinks) issues.push({ path, code: 'too_few_links', actual, expected: rule.minHttpLinks })
  }
  return issues
}
