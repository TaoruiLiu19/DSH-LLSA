const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u;
const effortLevels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const defaultModels = ['gpt-6.2-sol', 'gpt-6.1-terra'];
const defaultEfforts = ['medium', 'medium'];

function validPair(value, validate) {
  return Array.isArray(value) && value.length === 2 && value.every(item => typeof item === 'string' && validate(item));
}

export function isEffortLevel(value) {
  return effortLevels.has(value);
}

export function teamSettings(models, efforts = defaultEfforts) {
  if (!validPair(models, model => modelId.test(model)) || !validPair(efforts, isEffortLevel)) return null;
  return { models, efforts };
}

export const teamToolName = 'leanlink_choose_team';
const modelOptions = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-luna'];
const effortOptions = ['low', 'medium', 'high'];
const modelFields = ['firstModel', 'secondModel'];
const effortFields = ['firstEffort', 'secondEffort'];
const fields = Object.fromEntries([...modelFields, ...effortFields].map(key => [key, { type: 'string' }]));

export const teamTool = {
  name: teamToolName,
  description: 'Open the native LeanLink team form for the user to select two models and their reasoning efforts. Call when configuring or changing the team. Optionally prefill the current settings. The user must submit the form before the tool returns a selection.',
  inputSchema: { type: 'object', additionalProperties: false, properties: fields },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

function select(title, options, selected) {
  return { type: 'string', title, enum: [...new Set([...options, selected])], default: selected };
}

export function teamForm(args) {
  if (Object.keys(args).some(key => !Object.hasOwn(fields, key) || typeof args[key] !== 'string')) return null;
  const initial = teamSettings(
    modelFields.map((key, index) => args[key] ?? defaultModels[index]),
    effortFields.map((key, index) => args[key] ?? defaultEfforts[index]),
  );
  if (!initial) return null;
  const properties = {
    firstModel: select('子智能体 1 · 模型', modelOptions, initial.models[0]),
    firstEffort: select('子智能体 1 · 推理强度', effortOptions, initial.efforts[0]),
    secondModel: select('子智能体 2 · 模型', modelOptions, initial.models[1]),
    secondEffort: select('子智能体 2 · 推理强度', effortOptions, initial.efforts[1]),
  };
  return {
    mode: 'form',
    message: '配置 LeanLink 团队。low 适合快速核对，medium 适合日常分析，high 适合复杂排错。两位子智能体可分别选择。',
    requestedSchema: { type: 'object', properties, required: Object.keys(properties) },
  };
}

export function teamFormSelection(result, form) {
  if (result?.action === 'cancel' || result?.action === 'decline') return { status: 'cancelled' };
  const selection = result?.content;
  if (result?.action !== 'accept' || !selection || typeof selection !== 'object' || Array.isArray(selection)) return { status: 'invalid' };
  if (!Object.entries(form.requestedSchema.properties).every(([key, field]) => field.enum.includes(selection[key]))) return { status: 'invalid' };
  return { status: 'selected', models: modelFields.map(key => selection[key]), efforts: effortFields.map(key => selection[key]) };
}
