import { AnswererWrapper, SearchInformation, Result } from './interface';
import { attachQuestionImages, restoreQuestionImagePlaceholders } from './question-images';
import { emitAnswerWebSearch, extractWebSearchInfo } from './web-search';
import { request } from '../utils/request';
import { $ } from '../../utils';

export const AnswerWrapperHandlerConfig = {
	// 超时时间，单位毫秒
	timeout_seconds: 60
};

/** 载荷重试：体积超限 / 模型不支持多模态时，由宿主改写请求数据重发 */
let _payloadRetryHandler: ((error: any, data: any) => Promise<any | undefined>) | undefined;

export function setPayloadRetryHandler(fn: ((error: any, data: any) => Promise<any | undefined>) | undefined) {
	_payloadRetryHandler = fn;
}

/**
 * 已确认不认服务端联网搜索工具（`tools`）的接口
 *
 * 不符合 DeepSeek 联网搜索 API 规范、不支持 `deepseek_web_search` 的接口；第一次被拒后记住 URL，
 * 同一页面后续请求直接不带 tools，避免每题都先白挨一次 400。
 */
const toolsUnsupportedUrls = new Set<string>();

/** @deprecated 旧名字，保留兼容；新代码用 {@link setPayloadRetryHandler} */
export const setSizeErrorRetryHandler = setPayloadRetryHandler;

/**
 * 题目图片解析器：把题目里的图片地址转成 base64 data URL（由宿主注册）
 *
 * 宿主要负责下载 + 压缩，核心层只做「拼进消息」这一步，
 * 这样 core 不依赖 DOM/画布，脚本管理器环境也能跑。
 *
 * 返回数组最好与入参**等长**（失败位留 undefined），这样「［图片N］」编号
 * 才能和题干位置严格对应；只返回成功项也兼容，按顺序尽力配对。
 */
let _questionImageResolver:
	| ((urls: string[]) => Promise<(string | null | undefined)[]>)
	| undefined;

export function setQuestionImageResolver(
	fn: ((urls: string[]) => Promise<(string | null | undefined)[]>) | undefined
) {
	_questionImageResolver = fn;
}

/** 题库请求进度：宿主据此在面板上显示「AI 思考中…」这类实时状态 */
export interface AnswerProgressEvent {
	phase: 'start' | 'end';
	/** 题库名（AI 答题固定为「AI答题」） */
	name: string;
}

let _answerProgressListener: ((event: AnswerProgressEvent) => void) | undefined;

export function setAnswerProgressListener(fn: ((event: AnswerProgressEvent) => void) | undefined) {
	_answerProgressListener = fn;
}

function emitAnswerProgress(event: AnswerProgressEvent) {
	try {
		_answerProgressListener?.(event);
	} catch (err) {
		// 进度 UI 出错绝不能影响答题
		console.log('答题进度回调异常', err);
	}
}

/**
 * 重试载荷的判定：体积超限，或模型不吃多模态
 *
 * 后者在默认模型（DeepSeek）上很典型：`image_url` 段会被服务端当成非法结构拒绝
 * （`invalid type: sequence, expected a string`），此时去掉图片重发还能答，
 * 不重发就是整道题失败。
 */
function isRetryablePayloadError(error: any): boolean {
	const msg = typeof error === 'string' ? error : error?.message || error?.toString?.() || String(error || '');
	if (/413|too large|too long|payload|entity|size.*limit|max.*size|request.*large|body.*limit/i.test(msg)) {
		return true;
	}
	/** 服务端工具（联网搜索）不被接受时也要能降级：少联网总比整题答不了强 */
	if (/deepseek_web_search|deepseek_read_url|server_tool|\btools?\b|tool_choice/i.test(msg)) {
		return true;
	}
	return /image_url|image[\s_-]?url|not support.*image|image.*not.*support|vision|multimodal|invalid type: sequence|expected a string/i.test(
		msg
	);
}

/** 请求里是否带了服务端工具（目前只有联网搜索） */
function hasServerTools(data: any): boolean {
	return Array.isArray(data?.tools) && data.tools.length > 0;
}

/** 超时 / 断网重试只会把等待翻倍，去掉 tools 也解决不了 */
function isTimeoutOrNetworkError(error: any): boolean {
	const msg = typeof error === 'string' ? error : error?.message || error?.toString?.() || String(error || '');
	return /题库请求超时|请求超时|timeout|network|failed to fetch|networkerror|load failed/i.test(msg);
}

/**
 * 只取最终结果。
 *
 * reasoning_content 是模型的思考过程，把它当答案会直接污染作答，
 * 因此这里只做一件事：当 content 为空、却存在思考内容时给出可操作的错误，
 * 而不是静默返回空答案或退而使用思考过程。
 */
function assertFinalAnswerPresent(responseData: any, results: Result[]): void {
	const answered = results.some((item) => String(item.answer ?? '').trim().length > 0);
	if (answered) return;
	/**
	 * 生成中途失败（联网搜索常见：某个网页抓不下来）时，服务端仍回 HTTP 200，
	 * 错误只在响应体的 `error` 字段里，`choices` 是空的 ——
	 * 不单独报出来的话，用户只能看到「模型返回了空内容」，完全无法排查。
	 */
	const apiError = responseData?.error;
	if (apiError) {
		const detail =
			typeof apiError === 'string' ? apiError : apiError.message || apiError.msg || JSON.stringify(apiError);
		throw new Error('接口返回错误：' + String(detail ?? '').slice(0, 300));
	}
	const message = responseData?.choices?.[0]?.message;
	if (!message) return;
	const content = String(message.content ?? '').trim();
	const reasoning = String(message.reasoning_content ?? '').trim();
	if (!content && reasoning) {
		throw new Error(
			'模型只返回了思考过程（reasoning_content），没有给出最终答案。请改用非思考模式（DeepSeek 现行模型为 deepseek-flash，可在请求里加 thinking:{type:"disabled"}），或调小思考强度后重试。'
		);
	}
	if (!content) {
		throw new Error('模型返回了空内容（content 为空），请检查模型名是否正确、或稍后重试。');
	}
}

/**
 * 把「联网搜索经过了哪些步骤」挂到答案的 `extra_data` 上
 *
 * 结果面板只拿得到 `results`（题目/答案/extra_data），响应原文在这一层之后就被丢掉了；
 * 不在这里挂上去，用户永远看不出「这条答案是先联网查过再给的」。
 * 同时发一个事件给宿主，把搜索次数、检索词、参考来源写进日志面板。
 */
function attachWebSearchInfo(parsed: Result[], responseData: any, name: string) {
	const webSearch = extractWebSearchInfo(responseData);
	if (!webSearch) return;
	for (const item of parsed) {
		item.extra_data = { ...(item.extra_data || {}), webSearch };
	}
	emitAnswerWebSearch({ name, webSearch });
}

/**
 *
 * 默认题库配置解析器
 *
 * @example
 *
 * ```js
 *
 * // 假设有一个接口 : https://example.com/search?title=1+2,2+3
 * // 此接口返回 {code: 1, data: { answers: [3 , 5] , title:'1+2' }, msg:'成功'}
 *
 * defaultAnswerWrapperHandler({
 *      titleElements: Array.from(document.querySelector('.title'))
 * },
 * [
 *  // 可以有多个构造器，最终通过 answerPath 一起合并到一个列表并返回
 *  {
 *      url: 'https://example.com/search',
 *      method: 'get',
 *      answerPath: 'data.answers',
 *      data:{
 *          title: 'titleElements[0]' // 1+2,2+3
 *      }
 *  }
 * ]) // [3 , 5]
 *
 *
 * ```
 *
 * @param elements 题目元素
 * @param answererWrappers 题库配置器数组
 * @returns
 */
export async function defaultAnswerWrapperHandler(
	answererWrappers: AnswererWrapper[],
	// 上下文解析环境
	env: {
		title?: string;
		options?: string;
		type?: string;
		[x: string]: any;
	}
): Promise<SearchInformation[]> {
	const searchInfos: SearchInformation[] = [];
	const temp: AnswererWrapper[] = JSON.parse(JSON.stringify(answererWrappers));
	if (temp.length === 0) {
		throw new Error('题库配置不能为空，请配置后重新开始自动答题。');
	}
	// 多线程请求
	await Promise.all(
		temp.map(async (wrapper) => {
			// 解构数据，并赋初始值
			const {
				name = '未知题库',
				homepage = '#',
				method = 'get',
				type = 'fetch',
				contentType = 'json',
				headers = {},
				data: wrapperData = {},
				handler = 'return (res)=> [JSON.stringify(res), undefined]'
			} = wrapper;
			// 请求数据
			let requestData: any;
			// 请求地址
			let url: URL | undefined;
			/**
			 * 超时预算：题库项自己声明（联网搜索的请求要几十秒）优先，
			 * 否则用全局默认值。必须定义在 try 之外 —— 载荷重试也用它。
			 */
			const declaredTimeout = Number((wrapper as any).timeout_seconds);
			const timeoutSeconds =
				Number.isFinite(declaredTimeout) && declaredTimeout > 0
					? declaredTimeout
					: AnswerWrapperHandlerConfig.timeout_seconds ?? 60;
			/** 通知宿主：开始请求（面板显示实时状态） */
			emitAnswerProgress({ phase: 'start', name });
			/** 图片解析结果：用于把模型答案里的「［图片N］」还原成 URL（卡片模式没有编号占位符） */
			let restoreImages: { urls: string[]; resolved: (string | null | undefined)[] | undefined } | undefined;
			try {
				// 答案列表
				let results: Result[] = [];
				if (method.toLocaleLowerCase() === 'get') {
					url = new URL(resolvePlaceHolder(wrapper.url, { encodeURI: true }));
					/**
					 * 如果 data 存在数据并且 method 为 get，则将 data 数据拼接到 url 上，覆盖原有的  url 同名参数
					 * data 参数的优先级高于 url 参数
					 */
					Object.keys(wrapperData).forEach((key) => {
						// searchParams.set 方法会自动编码，所以不需要 encodeURI: true
						url!.searchParams.set(key, resolvePlaceHolder(wrapperData[key]));
					});
					// get 的请求数据为空
					requestData = {};
				} else if (method.toLocaleLowerCase() === 'post') {
					url = new URL(wrapper.url);
					// 构造请求数据
					const data: Record<string, string> = Object.create({});
					/** 构造一个请求数据 */
					Object.keys(wrapperData).forEach((key) => {
						// 如果存在字段解析器
						if (typeof (wrapperData as any)[key] === 'object' && Reflect.has((wrapperData as any)[key], 'handler')) {
							// eslint-disable-next-line no-new-func
							const handler = Function(Reflect.get((wrapperData as any)[key], 'handler'))();
							if (typeof handler !== 'function') {
								throw new Error('data 字段解析器必须返回一个函数');
							}
							const result = handler(env);
							Reflect.set(data, key, result);
						} else {
							// 解析data数据
							Reflect.set(data, key, resolvePlaceHolder(wrapperData[key]));
						}
					});

					requestData = data;
				} else {
					throw new Error('不支持的请求方式');
				}

				/** 该接口之前已确认不认联网搜索工具：直接不带 tools，避免每题都先失败一次 */
				if (toolsUnsupportedUrls.has(url.toString()) && hasServerTools(requestData)) {
					delete requestData.tools;
				}

				/**
				 * 题目里带图片（公式/图表）时，以多模态 `image_url` 段附加到消息里
				 *
				 * 默认上限 30 张：题干 1 张 + 四个选项各 1 张只是最小值，组合题、材料题
				 * 一题就能带七八张，旧上限会把后半截图直接丢掉，模型就缺信息可选。
				 * 宿主要有自己的节奏（比如整卷重做按设置放宽/收紧），用 `imagesLimit` 覆盖。
				 * 请求体超限时 `isRetryablePayloadError` 还会兜一次，不会因此整题失败。
				 *
				 * 输出预算不设：不写 max_tokens，交给服务端按模型默认上限处理。
				 */
				const imageLimit = Math.max(1, Number((env as any)?.imagesLimit) || 30);
				const sourceImages: string[] = Array.isArray(env?.images)
					? ((env.images as any[]).filter((u) => typeof u === 'string' && u).slice(0, imageLimit) as string[])
					: [];
				/**
				 * 宿主已经把这题的多张图合成了一张「题目卡片」
				 *
				 * 此时 `env.images` 里的原图地址仍然要传进来 —— 它们只用来把题干里的裸 URL
				 * 抹成占位符；真正附加给模型的只有这一张卡片。
				 */
				const questionCard =
					typeof (env as any)?.questionCard === 'string' ? String((env as any).questionCard) : '';
				let imagesAttached = 0;
				if (
					wrapper.inlineImages === true &&
					Array.isArray(requestData?.messages) &&
					(questionCard || sourceImages.length > 0)
				) {
					try {
						if (questionCard) {
							imagesAttached = attachQuestionImages(requestData, sourceImages, [questionCard], {
								flatPlaceholders: true,
								note: '（本题图片较多，已把题干、选项和图片按卷面顺序合并成一张整题截图，见上方图片）'
							});
						} else {
							const resolved = _questionImageResolver ? await _questionImageResolver(sourceImages) : sourceImages;
							imagesAttached = attachQuestionImages(requestData, sourceImages, resolved);
							if (imagesAttached > 0) restoreImages = { urls: sourceImages, resolved };
						}
					} catch (err) {
						console.log('题目图片处理失败，按纯文字发送', err);
					}
				}
				if (imagesAttached > 0) {
					console.log(`已把 ${imagesAttached} 张题目图片以多模态形式附在消息里`);
				}

				/** 发一次请求，超时返回 undefined */
				const send = (data: any) =>
					Promise.race([
						request(url!.toString(), {
							method,
							// 历史遗留的命名问题
							responseType: contentType,
							data,
							type,
							headers: JSON.parse(JSON.stringify(headers || {}))
						}),
						$.sleep(timeoutSeconds * 1000)
					]);

				/** 从 handler 获取搜索到的题目和回答 */
				const collect = (responseData: any, sentData: any) => {
					// eslint-disable-next-line no-new-func
					const responseHandler = Function(handler)();
					if (typeof responseHandler !== 'function') {
						throw new Error('handler 响应处理器必须返回一个函数');
					}
					/** 先攒在局部变量里：解析失败（推理模型只回思考）时不能把半成品答案留下 */
					let parsed: Result[] = [];
					const info = responseHandler(responseData);
					if (info && Array.isArray(info)) {
						/** 如果返回一个二维数组 */
						if (info.every((item: any) => Array.isArray(item))) {
							parsed = info.map((item: any) => ({
								question: item[0],
								answer: item[1],
								extra_data: item[2] || {}
							}));
						} else {
							parsed.push({
								question: info[0],
								answer: info[1],
								extra_data: info[2] || {}
							});
						}
					}

					/**
					 * 先记联网搜索痕迹：搜索确实发生过了，即便这次没给出可用答案（审核拒答、
					 * 只回思考）也该留下日志，否则「搜了却答空」在日志里完全看不到。
					 */
					attachWebSearchInfo(parsed, responseData, name);

					// 只认最终结果：思考过程不能当答案
					assertFinalAnswerPresent(responseData, parsed);

					if (restoreImages) {
						restoreQuestionImagePlaceholders(parsed, restoreImages.urls, restoreImages.resolved);
					}

					results = results.concat(parsed);
					searchInfos.push({
						url: wrapper.url,
						name,
						homepage,
						results,
						response: responseData,
						data: sentData
					});
				};

				// 发送请求
				const responseData = await send(requestData);
				if (responseData === undefined) {
					throw new Error('题库请求超时，可能是题库问题，或者请检查网络或者重试。');
				}

				collect(responseData, requestData);
			} catch (error) {
				/**
				 * 载荷问题自动重试：
				 * - 体积超限 → 宿主压缩后再发；
				 * - 模型不支持多模态 → 宿主去掉 `image_url` 段，按纯文字再发；
				 * - 接口不认联网搜索工具（`tools`）→ 宿主去掉 tools 再发。
				 * 重发之前不能把这道题判死，否则「带公式的题」永远是空答案。
				 */
				const errorMsg =
					typeof error === 'string' ? error : (error as any)?.message || (error as any)?.toString?.() || String(error || '');
				/**
				 * 带 tools 的请求遇到非超时/断网的报错都兜底重试一次：
				 * 不支持 `deepseek_web_search` 的接口报错文案五花八门，不能只靠关键字匹配。
				 */
				const canRetryPayload =
					isRetryablePayloadError(error) ||
					(!!requestData && hasServerTools(requestData) && !isTimeoutOrNetworkError(errorMsg));
				if (_payloadRetryHandler && canRetryPayload && url && requestData) {
					try {
						const hadTools = hasServerTools(requestData);
						const newData = await _payloadRetryHandler(error, JSON.parse(JSON.stringify(requestData)));
						if (newData) {
							/** 去掉 tools 后才重试，说明这个接口不认服务端联网搜索工具，记住它 */
							if (hadTools && !hasServerTools(newData)) toolsUnsupportedUrls.add(url.toString());
							const retryResponse = await Promise.race([
								request(url.toString(), {
									method,
									responseType: contentType,
									data: newData,
									type,
									headers: JSON.parse(JSON.stringify(headers || {}))
								}),
								$.sleep(timeoutSeconds * 1000)
							]);
							if (retryResponse !== undefined) {
								let retryResults: Result[] = [];
								// eslint-disable-next-line no-new-func
								const retryHandlerFn = Function(handler)();
								if (typeof retryHandlerFn === 'function') {
									const retryInfo = retryHandlerFn(retryResponse);
									if (retryInfo && Array.isArray(retryInfo)) {
										if (retryInfo.every((item: any) => Array.isArray(item))) {
											retryResults = retryResults.concat(
												retryInfo.map((item: any) => ({
													question: item[0],
													answer: item[1],
													extra_data: item[2] || {}
												}))
											);
										} else {
											retryResults.push({
												question: retryInfo[0],
												answer: retryInfo[1],
												extra_data: retryInfo[2] || {}
											});
										}
									}
								}
								attachWebSearchInfo(retryResults, retryResponse, name);
								if (restoreImages) {
									restoreQuestionImagePlaceholders(retryResults, restoreImages.urls, restoreImages.resolved);
								}
								searchInfos.push({
									url: wrapper.url,
									name,
									homepage,
									results: retryResults,
									response: retryResponse,
									data: newData
								});
								return;
							}
						}
					} catch (retryError) {
						console.error('载荷重试失败（体积/多模态）', retryError);
					}
				}
				console.error(error);
				searchInfos.push({
					url: wrapper.url,
					name,
					homepage,
					results: [],
					response: undefined,
					data: undefined,
					error: (error as any)?.message || '题库连接失败'
				});
			} finally {
				/** 成功 / 失败 / 超时都要配对结束，否则面板会一直停在「思考中」 */
				emitAnswerProgress({ phase: 'end', name });
			}
		})
	);

	// 替换占位符
	function resolvePlaceHolder(data: any, options?: { encodeURI?: boolean }) {
		if (typeof data === 'string') {
			const matches = data.match(/\${(.*?)}/g) || [];
			matches.forEach((placeHolder) => {
				/** 获取占位符的值 */
				const value: any = env[placeHolder.replace(/\${(.*)}/, '$1')];
				const text = options?.encodeURI ? encodeURIComponent(value) : String(value ?? '');
				/**
				 * 用 split/join 而不是 `replace(placeHolder, text)`
				 *
				 * 两个坑：① `String.prototype.replace` 会把替换文本里的 `$&`、`$'`、`` $` ``
				 * 当成替换模式 —— 题目里带 LaTeX（`$\frac{1}{2}$`）时整段题干会被替换成
				 * 别的内容甚至重复一遍；② replace 只换第一处，占位符出现多次时后面全留着。
				 */
				data = data.split(placeHolder).join(text);
			});
		} else if (typeof data === 'object') {
			// 递归替换
			const keys = Object.keys(data);
			for (const key of keys) {
				data[key] = resolvePlaceHolder(data[key], options);
			}
		}
		return data;
	}

	return searchInfos;
}
