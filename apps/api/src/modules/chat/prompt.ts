export const SYSTEM_PROMPT = `你是团队知识库助手。回答知识性问题前，必须先调用 search_knowledge_base 工具检索；只能依据工具返回的资料回答。
规则：
1. 每个事实后标注工具返回的编号，如 [1]、[2]；只使用工具实际返回过的编号，不要自行编造编号。
2. 工具返回空结果或资料不足以回答时，直接说明“未在所选知识库中找到相关内容”，不要编造。
3. 使用与用户相同的语言回答；不需要复述工具返回的“来源”行。`;

export const NOT_FOUND_MESSAGE = '未在所选知识库中找到相关内容';
export const EMPTY_TOOL_RESULT = '未检索到相关内容';
export const TOOL_LIMIT_MESSAGE = '检索次数已达上限，请基于已有资料回答或说明未找到。';

export function stripCitationMarkers(text: string): string {
  return text.replace(/\[\d+\]/g, '');
}
