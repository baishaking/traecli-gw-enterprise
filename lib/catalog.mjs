// lib/catalog.mjs —— 解析 Trae 的 get_config_list 快照，得到 id -> 模型元数据
//
// 快照是实测抓取的原始响应，不是手写配置；它会随 Trae 侧增删模型而过时，
// 所以这里对"结构异常"保持宽容并如实报告跳过了哪些条目，而不是静默丢弃。
import fs from 'node:fs';

// 这两个是辅助条目，不是可对话模型，对外不暴露
export const EXCLUDED_CONFIGS = new Set(['summary', 'custom_model_placeholder']);

// 原始目录过半条目失去后端参数时视为快照损坏；上游正常下架不能把服务永久卡死。
// 不使用固定模型数：上游条目可能减少，但空目录和大面积残缺仍必须拒绝启动。
export function isCatalogUsable(modelCount, rawCount) {
  return rawCount > 0 && modelCount > 0 && modelCount >= Math.ceil(rawCount / 2);
}

// Trae 官方思考档位枚举（渲染层代码里的 Set 原值）：之外的一律丢弃，不透传
export const EFFORT_LEVELS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * 读取并解析模型目录快照。
 * @returns {{models: object, skipped: string[], rawCount: number}}
 *   models: config_name -> { model, display, multimodal, promptMax, maxTokens, reasoning }
 *   skipped: 因缺 model_detail_list 而被跳过的 config_name
 */
export function loadCatalog(filePath) {
  const cat = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const models = {};
  const skipped = [];
  const list = cat.config_info_list || [];
  for (const c of list) {
    if (EXCLUDED_CONFIGS.has(c.config_name)) continue;
    const d = (c.model_detail_list || [])[0];
    if (!d) { skipped.push(c.config_name); continue; }
    models[c.config_name] = {
      model: d.model_name,
      display: c.display_config?.display_name || c.config_name,
      multimodal: c.display_config?.multimodal === true,
      promptMax: d.prompt_max_tokens || 0,
      maxTokens: d.max_tokens || 0,
      reasoning: c.display_config?.model_capability === 'reasoning_model',
    };
  }
  return { models, skipped, rawCount: list.length };
}

/** 档位归一：OpenAI 方言 minimal -> Trae 的 none；非官方枚举一律丢弃。 */
export function normalizeEffort(effort) {
  let e = effort;
  if (e === 'minimal') e = 'none';
  return EFFORT_LEVELS.has(e) ? e : undefined;
}

/**
 * 组装上游要求的 custom_model 形状（Trae 渲染层工厂函数的 13 字段，实测服务端 ACCEPTED）。
 * 注意 prompt_max_tokens 取自快照；快照可能低于真实上限（实测真实上下文远大于快照值），
 * 但上游对此字段宽容，故照传快照值以保持与 Trae 客户端一致。
 */
export function buildCustomModel(configName, meta, effort) {
  const cm = {
    provider: '',
    is_preset: true,
    config_name: configName,
    config_source: 1,
    model_name: meta.model,
    display_model_name: meta.display,
    ak: '',
    base_url: '',
    use_remote_service: true,
    multimodal: meta.multimodal,
    prompt_max_tokens: meta.promptMax,
  };
  if (effort) cm.reasoning_effort_level = effort;
  return cm;
}