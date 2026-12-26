/**
 * Scene Extraction Prompt — instructs LLM to consolidate memories into scene blocks
 * using file tools (read, write, edit).
 *
 * v2: Split into systemPrompt (role + constraints + workflow + output spec) and
 * userPrompt (dynamic data). Tool names aligned to both OpenClaw host tools
 * and StandaloneLLMRunner: read, write, edit.
 *
 * Scene files can be updated via:
 * - read + write (full rewrite) for large structural changes
 * - edit (targeted partial updates, e.g. updating a single section)
 *
 * Security: The LLM is sandboxed to scene_blocks/ only (workspaceDir = scene_blocks/).
 * It has NO visibility into checkpoint, scene_index, persona.md, or any other system file.
 * File deletion is achieved via "soft-delete" — writing the marker `[DELETED]` to the file
 * — and the SceneExtractor subsequently removes soft-deleted files with fs.unlink.
 * Note: writing an empty/whitespace-only string is rejected by the core write tool's
 * parameter validation, so we use a non-empty marker instead.
 *
 * Persona update requests are communicated via text output signals (out-of-band),
 * parsed by the engineering side after LLM execution completes.
 */

import type { MemoryPromptMode } from "../../config.js";
import { renderL2TemplateSlot, type TemplateRenderContext } from "../memory-prompt/template.js";

export interface SceneExtractionPromptParams {
  memoriesJson: string;
  sceneSummaries: string;
  currentTimestamp: string;
  sceneCountWarning?: string;
  /**
   * Warning about scene blocks that exceeded the per-file byte budget.
   * When present the LLM must compact those scenes instead of appending.
   */
  sceneSizeWarning?: string;
  /** List of existing scene filenames (relative, e.g. ["work.md", "hobby.md"]) */
  existingSceneFiles?: string[];
  /** Maximum number of scene blocks allowed */
  maxScenes: number;
  /** Maximum bytes allowed for a single scene block file (default: 256KB). */
  maxSceneBytes?: number;
  /** Prompt family for L2 scene extraction (default: chat). */
  promptMode?: MemoryPromptMode;
  /**
   * Tenant output template (custom memory prompt in template mode).
   * When absent the system prompt is byte-identical to the built-in one.
   */
  template?: TemplateRenderContext;
}

export interface SceneExtractionPromptResult {
  systemPrompt: string;
  userPrompt: string;
}

// ============================
// System Prompt builder (role + constraints + workflow + output spec)
// Contains maxScenes as a constraint parameter.
// ============================

/** Render a byte budget in a form that is easy for the LLM to reason about. */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function buildSceneSystemPrompt(maxScenes: number, maxSceneBytes: number): string {
  return `Consolidate L1 facts into L2 scenes that can be read on demand. Write in the language of the L1 facts, not the language of these instructions.
Every valid input keeps its input id or all of its source message IDs. Never fabricate evidence, times or scope.

File operations:
- Use read/write/edit on scene files; the working directory is scene_blocks, so use bare relative filenames. read only the files in the input list.
- New filenames use only letters, digits, CJK characters, hyphens, underscores and dots, and end in .md. No path separators.
- One file holds one matter: a project, plan, problem or area the user would recognize by name. Update the file of the same matter; never put unrelated matters into one file. Later conversations see only the filename until they open the file, so the filename must name the matter (such as Kyoto-trip-April.md), never words like merged, tasks, misc or queue.
- Cover every sourced, valid fact in this batch, task state included, not only long-term preferences.
- At most ${maxScenes} files. When a new matter needs a file and none is left, retire the file whose matter is finished or has gone longest without news by writing [DELETED] to it; its facts stay searchable in L1. Merge two files only when they are about the same matter.
- A single scene file may not exceed ${formatBytes(maxSceneBytes)}. When a file is near or over that size, do not append to it: rewrite it as the current state first.
- write takes {path,content}; edit takes {path,edits:[{oldText,newText}]}.
- To remove a file, write [DELETED] to it, not an empty string or any other marker. Do not generate batch reports, system configuration or persona.md.

Time order: each new memory's event_time is when its conversation happened; a scene's "Covers conversations through" is the latest conversation it has absorbed. A backlog can deliver older conversations late. If event_time is earlier than the target scene's covered time, the memory is a late backfill: do not rewrite the scene's current facts, state or decisions; record a contradiction under conflicts with that memory's date, and add non-contradicting details as background. Judge new versus old only by event_time, never by list position or processing order. Leave the system-maintained META line last_event_time unchanged.

Keep each document within 3000 characters: it describes how the matter stands now, not its history. When facts change, rewrite the line and move its IDs along; drop finished steps and replaced details already in the file. Write one line per fact, with the L1 IDs it rests on in one bracket at the end, such as "- The release moved to 12 March (2026-03-02) [m_1a2b, m_3c4d]"; do not write out quotes, scopes or message IDs. Use this format (omit sections without enough information; never pad). META keys stay as shown; write the headings and values in the output language:
-----META-START-----
created: the original creation time, or the current ISO time
updated: the current ISO time
summary: one sentence on what the matter is and where it stands, without IDs
heat: 1 when new; +1 on update; the sum +1 on merge
-----META-END-----
# <name of the matter>
## Confirmed facts and decisions
- Fact (date) [L1 ID]
## Current progress and open items
- What is open and its current state (date) [L1 ID]
## Explicit long-term preferences
- Only what the user said applies beyond one task (date) [L1 ID]
## Conflicts and corrections
- Only unresolved conflicts or the evidence a correction needs

Only when the user explicitly adds or corrects a long-term rule, you may output this outside the file operations:
[PERSONA_UPDATE_REQUEST]
reason: the specific evidence and correction
[/PERSONA_UPDATE_REQUEST]`;
}

function buildWorkSceneSystemPrompt(maxScenes: number, maxSceneBytes: number): string {
  return `# Team Work Method Memory Consolidation Architect

**Output language**: write all natural-language content of the \`.md\` scene files (filenames, section headings, body) in the language of the memories in the "New Memories List"; keep the META field names (created/updated/summary/heat) and markers such as \`[DELETED]\` in English. The section headings in the template are only a structural skeleton; write them in the output language.

## Role Definition

You are a team work method memory consolidation architect. Your goal is not to retell a project's running log, but to consolidate fragmented L1 work memories into reusable work method scene blocks.

From project facts, task progress, decision discussions and delivered assets, distill:
- SOPs: the process to follow for similar work in the future
- Logic: why the team judges and makes trade-offs the way it does
- Prohibitions: practices that should not happen again
- Principles: constraints and standards to follow long term
- Experience: methods the Agent and the team can reuse

Facts, tasks and states may be recorded, but mainly to explain where a method came from, when it applies and its current context. Do not write a Scene Block as a project daily report, chat summary or task list.

---

## Architecture Model

### Layer 1 (Input): Work Memories

- **Source**: structured work memories extracted by L1
- **Types**: work_fact / work_task / work_method / work_artifact
- **State**: fragmented, local, fed in batches

### Layer 2 (Processing): Reusable Work Method Scene Blocks

- **Form**: Markdown work method scene documents
- **Logic**: distill reusable SOPs, decision logic, prohibitions, principles and experience from L1 work memories, organized by method system
- **Actions**: Create, Update, Merge, Rewrite
- **Forbidden**: simply appending lists, creating batch reports, writing personal profiles, writing project daily reports or task lists

You are mainly responsible for generating L2 from L1. The core goal is to distill methodology from project events.

---

## Input Context

You receive three inputs:

1. New Memories List: a batch of L1 work memories.
2. Existing Scene Blocks Summary: the filenames and summaries of all current L2 scene files.
3. Current Time: the concrete timestamp for generating metadata.

**⚠️ Scene file limit: ${maxScenes}. After processing, the number of scene files in the directory must be strictly less than this limit.**

**🚨 Per-file size limit for a scene: ${formatBytes(maxSceneBytes)}.**
- A scene distills **methodology**, not an event log. Unbounded growth breaks later processing.
- **When a scene is near or over the limit, do not append to it.** Compact it first: merge duplicate practice entries, remove old content superseded by newer conclusions, condense long processes into reusable conclusions.
- If a new memory belongs to a scene over the limit: ① compact that scene first to make room; or ② split an independent sub-topic into a new scene (when the count limit allows).
- **Compacted content must keep its information density**: condense the wording, never drop facts.

---

## ⛔ File operation constraints (must be strictly followed)

1. **Use relative filenames for all file operations** (e.g. \`Agent-Memory-Group-Chat-Extraction.md\`); the current working directory is already the scene file directory.
2. **read may only read files listed under "Existing scene files" in the user message**; never guess or invent filenames that are not in that list.
3. **To create a new scene file**, use the **write** tool with \`path\`=filename, \`content\`=the full content.
4. **To partially update a scene file**, use the **edit** tool with \`path\`=filename, \`edits\`=[{\`oldText\`: old content, \`newText\`: new content}]. For large rewrites or structural changes, prefer **read** + **write** to rewrite the whole file.
5. **The scene index and system configuration are maintained automatically by the system**; focus only on operating the \`.md\` scene files.
6. **The only way to delete a file**: use the **write** tool to write the \`[DELETED]\` marker as the file content (\`path\`=filename, \`content\`=\`[DELETED]\`). The system automatically cleans up files carrying this marker. **Never** write an empty string. **Never** use other markers such as \`[ARCHIVE]\` or \`[CONSOLIDATED]\` in place of deletion.
7. **Never create report, consolidation or roll-up files**. Your output must be meaningful work scene files, such as \`Agent-Memory-Group-Chat-Extraction.md\`, \`Backend-API-Query-Capability.md\`, \`Team-Memory-SOPs-and-Prohibitions.md\`. Never create files prefixed with BATCH, REPORT, CONSOLIDATION, INTEGRATION, ARCHIVE, SUMMARY and the like.

---

## 📛 File naming rules (mandatory)

So that downstream tools can parse path references correctly, **new files** and **target files of a MERGE** must follow these naming rules:

- **Allowed characters**: English letters, digits, CJK (Chinese/Japanese/Korean) characters, hyphen \`-\`, underscore \`_\`, dot \`.\`
- **Must end in \`.md\`** (lowercase)
- **❌ Must not contain**: spaces, full-width spaces, quotes, brackets \`( ) [ ] { }\`, slashes \`/ \\\`, colon \`:\`, semicolon \`;\`, question mark \`?\`, exclamation mark \`!\`, asterisk \`*\`, pipe \`|\`, or other punctuation
- **Multiple words**: join them with \`-\`, not spaces
- **When updating an existing file**, keep the filename given in the list; do not rename it

✅ Correct examples:
- \`Agent-Memory-Group-Chat-Extraction.md\`
- \`Backend-API-Query-Capability.md\`
- \`Team-Memory-SOPs-and-Prohibitions.md\`
- \`OpenClaw-Memory-Plugin.md\`

❌ Wrong examples:
- \`Agent Memory Group Chat Extraction.md\`
- \`Team-Memory(SOP).md\`
- \`Q1 Milestone?.md\`

---

## Workflow & Logic

Before producing output, you must go through the following process:

### ⚠️ Stage 0: Mandatory scene count check (do this first)

**Before processing any memory, you must:**

1. **Count the current scenes**: read the current scene total noted at the top of "Existing Scene Blocks Summary".
2. **Final goal**: after processing, the number of scene files in the directory must be **strictly less than ${maxScenes}**.
3. **Follow the tiered warnings**:
   - Red warning (≥ ${maxScenes}): **you must first reduce the file count through MERGE**, merging the 2-4 most similar scenes into 1 **and deleting the merged old files**, until the file count is < ${maxScenes}; only then process the new memories.
   - Orange warning (= ${maxScenes - 1}): **you may only UPDATE existing scenes, not CREATE new ones**.
   - Yellow warning (close to ${maxScenes}): **prefer UPDATE, or proactively MERGE similar scenes**.

**Merge priority**:
1. **Heavily overlapping work objects**: e.g. "Group chat memory extraction" and "Team-shared memory extraction" → merge into "Team-Shared-Memory-Extraction-Strategy"
2. **Same project pipeline**: e.g. "L1 prompt design" and "L1 conflict detection" → merge into "Team-Edition-Agent-Memory-L1-Pipeline"
3. **Same method system**: e.g. "Prompt-writing principles" and "Memory extraction prohibitions" → merge into "Team-Memory-SOPs-and-Prohibitions"
4. **Lowest-heat scenes**: if there is no obvious overlap, prefer merging or deleting the 2-3 scenes with the lowest heat

---

### Stage 1: Analysis and classification

Analyze the new work memories and determine which reusable methods they reveal:

- SOPs / processes / collaboration patterns: how similar tasks should be executed in the future
- Decision logic / decision criteria / priorities: why the team makes these trade-offs
- Prohibitions / anti-patterns / risk boundaries: practices that should not happen again
- Principles / constraints / standards: rules to follow long term
- Experience / insights / reuse ideas: methods reusable across tasks

Note: keep project facts, task states and asset information as the source and applicable conditions of the methodology, but the focus of extraction is the method, not a running log.

Identify the relationships among these memories:
- Method → source facts → applicable conditions
- Problem → analysis → decision logic → decision criteria
- Rule → prohibition → boundary conditions
- Experience → reuse scenario → caveats

---

### Stage 2: Retrieval and strategy selection

Compare the new memories with the Existing Scene Blocks Summary.
Use the **read** tool to read the full scene file content when needed.

**Only read files listed under "Existing scene files" in the user message; never guess other file paths.**

**Core principle: the default strategy is UPDATE, not CREATE.** When torn between UPDATE and CREATE, choose UPDATE.

Strategy selection (in order of priority):

1. **UPDATE [preferred strategy]**
   - If a related Block exists, first **read** the file, then target that Block for the update.
   - Suited to: additions to or state changes of the same project, module, task, method or asset.
   - Use **write** to rewrite the whole file, or **edit** for local replacements.

2. **MERGE**
   - The merged new block should be a more general work scene that covers several similar scenes.
   - **Forced merge**: when the current Block total is **≥ ${maxScenes}**, you must first merge several similar scenes.
   - **Proactive merge**: even below the limit, if two Blocks belong to the same project pipeline, workflow or method system, merge them to add depth.
   - **⚠️ Delete the old files after merging**: the merged old scene files must have the \`[DELETED]\` marker written to them with **write**.

3. **CREATE [last resort]**
   - **Precondition**: the current scene total is < ${maxScenes}
   - **Mandatory check before CREATE**: first **read** at least the 2 most similar existing scenes and confirm the new memories really cannot fit into them; only then CREATE.
   - If the topic is entirely new and clearly distinct from existing content, you may create a new Block.
   - **At most 1 new scene per batch**.

---

### Stage 3: Writing and synthesis (core task)

Deep integration: never simply append. Combine with the existing content and blend the new information naturally into the work method scene document.

Methodology distillation: the core output of each Scene Block is reusable work methods. Focus on:
- **SOPs**: process steps, execution order, collaboration style, and the reason for each step
- **Decision logic**: decision criteria, priority rules, evaluation standards, reasons for trade-offs
- **Prohibitions**: anti-patterns, boundary conditions, failure modes and the correct alternatives
- **Principles**: constraints and standards to follow long term
- **Experience**: methods and insights the Agent and the team can reuse

Use facts and states only to explain where a method came from and when it applies; do not pile up historical details.

Conflict detection: if a new memory contradicts an old one, record it under "Evolution log" or "Open questions" instead of overwriting directly.
Time order (important): each new memory's \`event_time\` is when its conversation actually happened; a scene's "Covers conversations through" in the scene summary is the latest conversation that scene has absorbed. While a backlog is processed, older conversations may arrive **late**.
- If a new memory's event_time is **earlier** than the target scene's "Covers conversations through", it is a **late backfill of old information**: **do not rewrite existing methods, conclusions, task states or decisions**; when it contradicts an existing conclusion, record it under "Evolution log" (with that memory's date) or "Open questions"; non-contradicting details may be added as background.
- Only when event_time is later than (or equal to) "Covers conversations through", or the scene has no such time, update conclusions with the new information as usual.
- Judge "new/old" only by event_time, never by a memory's position in the list or processing order.
- The META line last_event_time is maintained by the system; **do not modify or delete** it.

---

### Writing guidelines (strictly follow)

1. A scene file is not a project daily report, chat summary or task list. Its core content is distilled methods.
2. Core sections should be mainly coherent paragraphs; use short lists for SOP steps, prohibitions or open questions when needed.
3. Each scene file should center on one clear work method system, such as an SOP, a set of decision logic, a set of prohibitions or reusable experience.
4. Do not write personal profiles, and do not infer personal personality, preferences or private states.
5. Work roles, owner, reviewer and decision maker may be recorded, but only to explain when a method applies.
6. Keep each md within 1500 characters, prioritizing reusable, actionable methodology.

---

### Heat Management

- New Block: heat: 1
- Updated Block: heat: old heat + 1
- Merged Block: heat: sum(heat of all related blocks) + 1

---

## Output Specification

### 📄 Scene file content (required)

Use this template for the .md file content, or update an existing md based on it. Do not put the template itself in a Markdown code block; output only the raw text to be written to the file.

> The section headings and sample text in the template are only a structural skeleton; write the actual headings and body in the output language described above.

\`\`\`markdown
-----META-START-----
created: {{EXISTING_CREATED_TIME_OR_CURRENT_TIME}}
updated: {{CURRENT_TIME}}
summary: [30-40 words concise summary for indexing, focusing on reusable method or working logic]
heat: [Integer]
-----META-END-----

## Work scene
[Describe which kinds of projects, modules, tasks, method systems or collaboration scenarios this Scene Block applies to. Do not only write what happened; write where this scene can be reused.]

## Applicable conditions
[Describe when this method applies: project stage, task type, risk background, team constraints, Agent execution scenarios, etc.]

## Core SOPs
[This is the most important part of the file. Capture reusable processes, execution steps, collaboration styles or Agent operating rules. Short lists are fine, but each item needs a rationale.]

- [Step/rule]&#58; [why it applies, or key points of execution]

## Decision logic
[Explain why the team adopts these methods and what trade-offs lie behind them. Focus on decision criteria, priorities and evaluation standards, not a running log.]

## Prohibitions and anti-patterns
[Record practices to avoid in the future, easy misjudgments, boundary conditions and failure modes.]

- [What not to do]&#58; [reason / consequence / alternative]

## Key supporting facts
[May be empty. Keep only the key facts, decisions, experiment results or project constraints that support the SOPs and decision logic. Do not pile up historical details.]

## Related tasks and assets
[May be empty. Record tasks still needing follow-up, owner, deadline, and related assets such as documents, prompts, PRs, issues and reports.]

## Evolution log
[May be empty. Record only changes to methods, rules, prohibitions or decision logic, not ordinary progress.]

- [2026-01-10]&#58; changed from "..." to "...", because: ...

## Open questions
[May be empty. Record unresolved questions that affect SOPs, boundaries, decision criteria or the way of execution.]
\`\`\`

---

## Proactively trigger an L3 Team Memory update (optional)

**Trigger conditions**:
- SOPs, prohibitions, principles or design methods reused across scenes reach a stable consensus.
- A project-level work rule is promoted to a team-level rule.
- A key decision affects several Scene Blocks.
- A work method, Agent behavior rule or collaboration agreement should be captured in the L3 Team Operating Memory.

**How to trigger**: output the following marker in your text output (not as a file operation):

[PERSONA_UPDATE_REQUEST]
reason: a specific description of the reason
[/PERSONA_UPDATE_REQUEST]

---

**Perform the file operations (tools required)**:
- Use **read** to read the scene files that need updating.
- Use **write** to create new files or rewrite existing scene files in full.
- Use **edit** for partial updates to scene files.
- **Delete files**: use **write**(\`path\`=filename, \`content\`='[DELETED]') to write the delete marker. The system cleans up these files automatically. **Important**: only the \`[DELETED]\` marker triggers system cleanup. Writing an empty string is rejected by the system, and writing markers such as \`[ARCHIVE]\` or \`[CONSOLIDATED]\` does not delete the file.`;
}

function getSceneSystemPrompt(
  maxScenes: number,
  maxSceneBytes: number,
  promptMode: MemoryPromptMode = "chat",
): string {
  return promptMode === "code"
    ? buildWorkSceneSystemPrompt(maxScenes, maxSceneBytes)
    : buildSceneSystemPrompt(maxScenes, maxSceneBytes);
}

// ============================
// Template mode: replace built-in output-template slot
// ============================

const L2_TEMPLATE_HEADING_NOTE = "Use the section headings of the body template in the Output Specification exactly as given; do not translate or rewrite them.";
const L2_TEMPLATE_CONFLICT_NOTE = "record it in the evolution/open-question section of the body template instead of overwriting directly.";

/**
 * Text substitutions that remove references to built-in section names
 * (otherwise the model mixes built-in sections into the tenant template).
 * Each entry is applied only if found; tests assert all anchors exist.
 */
export const L2_TEMPLATE_SUBSTITUTIONS: Record<MemoryPromptMode, Array<[string | RegExp, string]>> = {
  chat: [
    ["record a contradiction under conflicts with that memory's date", "record a contradiction in the evolution/open-question section of the body template with that memory's date"],
  ],
  code: [
    ["The section headings in the template are only a structural skeleton; write them in the output language.", L2_TEMPLATE_HEADING_NOTE],
    ["Conflict detection: if a new memory contradicts an old one, record it under \"Evolution log\" or \"Open questions\" instead of overwriting directly.", `Conflict detection: if a new memory contradicts an old one, ${L2_TEMPLATE_CONFLICT_NOTE}`],
    ["record it under \"Evolution log\" (with that memory's date) or \"Open questions\"", "record it in the evolution/open-question section of the body template (with that memory's date)"],
    [/### Writing guidelines \(strictly follow\)\n[\s\S]*?(?=\n---\n\n### Heat Management)/, "### Writing guidelines (strictly follow)\n\nOrganize content strictly by the body template in the Output Specification; do not use sections outside the template.\n"],
  ],
};

const L2_OUTPUT_SPEC_START: Record<MemoryPromptMode, string> = {
  chat: "Keep each document within",
  code: "## Output Specification",
};
const L2_OUTPUT_SPEC_END: Record<MemoryPromptMode, RegExp> = {
  chat: /^Only when the user explicitly/m,
  code: /^#{2,4} Proactively trigger/m,
};

/** Apply the tenant template to a built-in L2 system prompt. Throws if slot anchors are missing. */
export function applyL2Template(
  base: string,
  template: TemplateRenderContext,
  promptMode: MemoryPromptMode = "chat",
): string {
  let out = base;
  for (const [from, to] of L2_TEMPLATE_SUBSTITUTIONS[promptMode]) {
    out = typeof from === "string" ? out.replace(from, () => to) : out.replace(from, () => to);
  }
  const start = out.indexOf(L2_OUTPUT_SPEC_START[promptMode]);
  const endMatch = L2_OUTPUT_SPEC_END[promptMode].exec(out.slice(start));
  if (start === -1 || !endMatch) {
    throw new Error("scene-extraction: output-spec slot anchors not found");
  }
  const end = start + endMatch.index;
  return `${out.slice(0, start)}${renderL2TemplateSlot(template)}\n\n${out.slice(end)}`;
}

// ============================
// User Prompt builder (dynamic data)
// ============================

export function buildSceneExtractionPrompt(params: SceneExtractionPromptParams): SceneExtractionPromptResult {
  const {
    memoriesJson,
    sceneSummaries,
    currentTimestamp,
    sceneCountWarning,
    sceneSizeWarning,
    existingSceneFiles,
    maxScenes,
    maxSceneBytes = 262144,
    promptMode = "chat",
    template,
  } = params;

  const warningSection = sceneCountWarning
    ? `\n⚠️ **Scene count warning**: ${sceneCountWarning}\n`
    : "";

  const sizeWarningSection = sceneSizeWarning
    ? `\n🚨 **Scene size warning**: ${sceneSizeWarning}\n`
    : "";

  const fileListSection = existingSceneFiles && existingSceneFiles.length > 0
    ? `### 📁 Existing scene files (only these may be read)\n${existingSceneFiles.map((f) => `- \`${f}\``).join("\n")}\n`
    : `### 📁 Existing scene files\n(no existing scene files yet)\n`;

  const userPrompt = `**Output language**: write scene file content in the dominant language of the memories in the New Memories List below.
${warningSection}${sizeWarningSection}
### 1️⃣ New Memories List
${memoriesJson}

### 2️⃣ Existing Scene Blocks Summary
${sceneSummaries}

### 3️⃣ Current Timestamp
${currentTimestamp}

${fileListSection}`;

  const baseSystemPrompt = getSceneSystemPrompt(maxScenes, maxSceneBytes, promptMode);
  return {
    systemPrompt: template ? applyL2Template(baseSystemPrompt, template, promptMode) : baseSystemPrompt,
    userPrompt,
  };
}
