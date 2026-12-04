/** 题目答案 */
export interface Result {
	question: string;
	answer: string;
	extra_data?: object;
}

/** 题库查询信息 */
export interface SearchInformation {
	results: Result[];
	name: string;
	url?: string;
	/** 主页 */
	homepage?: string;
	/** 题目答案 */
	/** 请求响应内容 */
	response?: any;
	/** 请求发起内容 */
	data?: any;
	/** 错误数据 */
	error?: string;
}

/**
 * 题库配置器
 */
export interface AnswererWrapper {
	/** 答题器请求路径 */
	url: string;
	/** 题库名字 */
	name: string;
	/** 题库网址 */
	homepage?: string;
	/** 请求数据 */
	data?: Record<string, any>;
	/** 请求方法 */
	method: 'post' | 'get';
	/** 定义 handler 中的参数类型 */
	contentType: 'json' | 'text';
	/** 请求模式 */
	type: 'fetch' | 'GM_xmlhttpRequest';
	/** 附带请求头 */
	headers: Record<string, string>;
	/**
	 * 是否把题目里的图片（公式/图表）以多模态 `image_url` 段附在消息里
	 *
	 * 只有 AI 答题这类对话接口才该开启：题目里的图片对普通题库接口没有意义。
	 * 开启后由宿主注册的图片解析器把图片下载压缩成 `data:image/...;base64,...`，
	 * 核心层把它们作为标准 OpenAI 多模态段追加到 user 消息，并把题干里那段
	 * 无意义的图片地址换成「［图片N］」占位符。
	 *
	 * 注意：纯文本模型（DeepSeek 等）会拒绝 `image_url` 段，此时走
	 * {@link setPayloadRetryHandler} 的降级重试，去掉图片再发。
	 */
	inlineImages?: boolean;
	/**
	 * 单次请求的超时秒数，覆盖 {@link AnswerWrapperHandlerConfig.timeout_seconds}
	 *
	 * 默认 60s 对普通题库够用，但「服务端先联网检索再作答」的请求要几十秒，
	 * 用默认值会把还在检索的请求掐掉，表现成「题库请求超时」。
	 */
	timeout_seconds?: number;
	/**
	 * 此选项是个字符串， 使用 [Function(string)](https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Reference/Global_Objects/Function) 构造方法进行解析生成方法
	 *
	 * 方法传入一个参数 : 请求获取到的文本 ，可以使用 contentType 定义文本类型
	 *
	 * 对返回的数据进行自定义解析
	 *
	 * 并且返回一个数组 : `[题目, 答案]`
	 *
	 * 或者二维数据 : `[[题目1, 答案1],[题目2, 答案2], ...`
	 *
	 * 如果搜不到则返回 undefined
	 *
	 * @example
	 *
	 * ```js
	 * {
	 *      handler: `return (res)=> res.code === 0 ? undefined : [res.question, undefined]`
	 * }
	 * ```
	 *
	 */
	handler: string;
}
