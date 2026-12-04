/**
 * DeepSeek 官方「联网搜索」服务端工具的响应痕迹
 *
 * 官方把联网搜索做成了服务端工具：模型自己决定搜不搜，搜索/抓网页都在服务端完成，
 * 客户端既不执行工具、也拿不到中间过程 —— 全部痕迹只在响应的两个扩展字段里：
 *
 * - `message.server_tool_calls`：每一步的思考 + 该步发起的调用（`action.queries`、`sources`、`page`）；
 * - `message.annotations`：正文引用（`url_citation`），无引用时不返回。
 *
 * 这里只做「把痕迹整理成人能看的信息」，供结果面板展示、日志记录使用；
 * 不参与答案解析，取不到痕迹时一律返回 undefined。
 */

/** 联网搜索参考来源 */
export interface WebSearchSource {
	url: string;
	/** 未知标题时用 url 本身 */
	title: string;
	/** 站点名（官方 `sources[].site_name`，引用字段里没有） */
	site?: string;
}

/** 一次答题里实际发生的联网搜索 */
export interface WebSearchInfo {
	/** 搜索/读链接的调用次数（一次调用可带多个检索词） */
	count: number;
	/** 其中失败的次数（网页抓不下来、被站点拦截等） */
	failed: number;
	/** 失败原因码（`url_not_accessible`、`url_not_allowed`、`unavailable` 等，去重） */
	errors: string[];
	/** 检索词（去重，按出现顺序） */
	queries: string[];
	/** 参考来源（去重，按出现顺序） */
	sources: WebSearchSource[];
}

/** 检索词/来源都只留前几个：面板一行放不下，日志也不该刷屏 */
const MAX_QUERIES = 8;
const MAX_SOURCES = 8;

/**
 * 从 Chat Completions 响应里取出联网搜索痕迹
 *
 * 只看第一个 choice：AI 答题永远只发一条 user 消息、`n` 也没设过。
 *
 * @returns 没有发生任何联网调用时返回 undefined（普通答题不产生这个字段）
 */
export function extractWebSearchInfo(responseData: any): WebSearchInfo | undefined {
	const message = responseData?.choices?.[0]?.message;
	if (!message) return undefined;

	const steps: any[] = Array.isArray(message.server_tool_calls) ? message.server_tool_calls : [];
	const annotations: any[] = Array.isArray(message.annotations) ? message.annotations : [];

	const queries: string[] = [];
	const sources: WebSearchSource[] = [];
	const errors: string[] = [];
	const seen = new Set<string>();
	let count = 0;
	let failed = 0;

	const addSource = (url?: any, title?: any, site?: any) => {
		const href = String(url || '').trim();
		if (!href || seen.has(href) || sources.length >= MAX_SOURCES) return;
		seen.add(href);
		sources.push({
			url: href,
			title: String(title || '').trim() || href,
			...(site ? { site: String(site).trim() } : {})
		});
	};

	for (const step of steps) {
		const calls: any[] = Array.isArray(step?.calls) ? step.calls : [];
		for (const call of calls) {
			const type = String(call?.type || '');
			if (type !== 'deepseek_web_search' && type !== 'deepseek_read_url') continue;
			count += 1;
			if (call?.status === 'failed') {
				failed += 1;
				const code = String(call?.error?.code || '').trim();
				if (code && !errors.includes(code)) errors.push(code);
			}

			const action = call?.action || {};
			if (type === 'deepseek_read_url') {
				addSource(call?.page?.url || action.url, call?.page?.title);
				continue;
			}

			const list: any[] = Array.isArray(action.queries) ? action.queries : action.query ? [action.query] : [];
			for (const item of list) {
				const text = String(item || '').trim();
				if (!text || queries.includes(text) || queries.length >= MAX_QUERIES) continue;
				queries.push(text);
			}
			for (const source of Array.isArray(call?.sources) ? call.sources : []) {
				addSource(source?.url, source?.title, source?.site_name);
			}
			/** 深度思考搜索会 open_page / find_in_page：打开过的页面同样算参考来源 */
			if (action.type === 'open_page' || action.type === 'find_in_page') addSource(action.url);
		}
	}

	for (const item of annotations) {
		const citation = item?.url_citation;
		if (citation) addSource(citation.url, citation.title);
	}

	if (count === 0 && sources.length === 0) return undefined;
	return { count, failed, errors, queries, sources };
}

/** 联网搜索事件：宿主据此把「搜了几次、参考了什么」写进日志面板 */
export interface AnswerWebSearchEvent {
	/** 题库名（AI 答题固定为「AI答题」） */
	name: string;
	webSearch: WebSearchInfo;
}

let _webSearchListener: ((event: AnswerWebSearchEvent) => void) | undefined;

export function setAnswerWebSearchListener(fn: ((event: AnswerWebSearchEvent) => void) | undefined) {
	_webSearchListener = fn;
}

export function emitAnswerWebSearch(event: AnswerWebSearchEvent) {
	try {
		_webSearchListener?.(event);
	} catch (err) {
		// 记日志出错绝不能影响答题
		console.log('联网搜索日志回调异常', err);
	}
}
