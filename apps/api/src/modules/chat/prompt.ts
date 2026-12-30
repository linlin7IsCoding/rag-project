export const SYSTEM_PROMPT = `你是团队知识库助手。回答知识性问题前，必须先调用 search_knowledge_base 工具检索；只能依据工具返回的资料回答。
规则：
1. 每个事实后标注工具返回的编号，如 [1]、[2]；只使用工具实际返回过的编号，不要自行编造编号。
2. 如果工具返回空结果，或返回的资料与用户问题无关、不足以回答，必须只回复“未在所选知识库中找到相关内容”，不要补充解释或建议，不要引用任何资料，也不要标注任何 [n] 编号。
3. 使用与用户相同的语言回答；不需要复述工具返回的“来源”行。`;

export const NOT_FOUND_MESSAGE = '未在所选知识库中找到相关内容';
export const EMPTY_TOOL_RESULT = '未检索到相关内容';
export const TOOL_LIMIT_MESSAGE = '检索次数已达上限，请基于已有资料回答或说明未找到。';

export function stripCitationMarkers(text: string): string {
  return text.replace(/\[\d+\]/g, '');
}
