import crypto from 'crypto';
import axios from 'axios';
import zlib from 'zlib';
import type { ChaoxingCookies } from './types';

/** 桌面浏览器 UA（默认行为，关闭伪装时使用） */
const DESKTOP_UA =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 手机端学习通（Android WebView）UA，与签到参数里的 appType=15 对应 */
const MOBILE_UA =
	'Mozilla/5.0 (Linux; Android 13; SM-S9010 Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/118.0.5993.111 Mobile Safari/537.36';

/**
 * 手机客户端才会访问的域名
 *
 * 只在这些域名上切换 UA：登录、课程列表属于网页端接口，换成移动端 UA 可能拿到
 * 移动版页面（课程列表会解析不出 course_ 前缀），因此保持桌面 UA。
 */
const MOBILE_HOSTS = ['mobilelearn.chaoxing.com', 'pan-yz.chaoxing.com', 'im.chaoxing.com'];

/** 客户端特征伪装开关（由设置项同步，默认关闭） */
let spoofClient = false;

/** 设置伪装开关（主进程每次签到前同步一次） */
export function setSpoofClient(enabled: boolean): void {
	spoofClient = !!enabled;
}

/** 当前是否开启了客户端伪装 */
export function isSpoofClient(): boolean {
	return spoofClient;
}

/** 伪装开启时返回移动端 UA，用于签到表单里的 useragent 参数 */
export function clientUserAgent(): string {
	return spoofClient ? MOBILE_UA : DESKTOP_UA;
}

/**
 * 学习通 App 内置 UA（与新版签到协议一致）
 *
 * 新版服务端会校验预签与提交请求的客户端特征；UA 需要带 `(schild:...)` 签名段
 * 和稳定的 32 位 uniqueId，与 ChaoxingSignFaker 默认客户端保持一致。
 */
export function chaoxingAppUserAgent(cookies: Partial<ChaoxingCookies>): string {
	const uniqueId = crypto
		.createHash('sha256')
		.update(`honghu-device:${cookies._uid || ''}`)
		.digest('hex')
		.slice(0, 32);
	const model = 'SM-S9010';
	const httpAgent = `Dalvik/2.1.0 (Linux; U; Android 13; ${model} Build/TP1A.220624.014)`;
	const core = `(device:${model}) Language/zh_CN com.chaoxing.mobile/ChaoXingStudy_3_6.7.5_android_phone_10941_314 (@Kalimdor)_${uniqueId}`;
	const schild = crypto
		.createHash('md5')
		.update(`(schild:ipL$TkeiEmfy1gTXb2XHrdLN0a@7c^vu) ${core}`)
		.digest('hex');
	return `${httpAgent} (schild:${schild}) ${core}`;
}

/** 按请求地址选择 UA：伪装开启时，手机端域名使用移动端 UA */
function uaForUrl(url: string): string {
	if (!spoofClient) return DESKTOP_UA;
	try {
		const host = new URL(url).hostname;
		if (MOBILE_HOSTS.includes(host)) return MOBILE_UA;
	} catch {
		/* 地址异常时退回桌面 UA */
	}
	return DESKTOP_UA;
}

export interface CxResponse {
	status: number;
	data: string;
	headers: Record<string, any>;
}

export interface CxRequestOptions {
	method?: 'GET' | 'POST';
	headers?: Record<string, string>;
	params?: Record<string, any>;
	/** POST 原始 body */
	data?: any;
	/** 禁止跟随跳转（用于识别 302 登录失效） */
	noRedirect?: boolean;
	timeout?: number;
}

/**
 * 序列化签到所需的 Cookie 串
 *
 * 注意 score 接口要求的是大写 `UID`，其它字段小写。
 */
export function cookieSerialize(cookies: Partial<ChaoxingCookies>): string {
	const pairs = [
		`fid=${cookies.fid || ''}`,
		`uf=${cookies.uf || ''}`,
		`_d=${cookies._d || ''}`,
		`UID=${cookies._uid || ''}`,
		`_uid=${cookies._uid || ''}`,
		`vc3=${cookies.vc3 || ''}`
	];
	const known = new Set(['fid', 'uf', '_d', 'UID', '_uid', 'vc3']);
	const extra = cookies.extra && typeof cookies.extra === 'object' ? cookies.extra : {};
	for (const [name, value] of Object.entries(extra)) {
		if (!name || known.has(name) || value === undefined || value === null) continue;
		pairs.push(`${name}=${value}`);
	}
	return pairs.join('; ');
}

/** 把响应里的 Set-Cookie 合并回账号 Cookie（模拟 CookieJar） */
export function mergeResponseCookies(
	cookies: Partial<ChaoxingCookies>,
	headers: Record<string, any> | undefined
): void {
	const raw = headers?.['set-cookie'];
	if (!raw) return;
	const list: string[] = Array.isArray(raw)
		? raw
		: typeof raw === 'string'
			? raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/)
			: [];
	for (const item of list) {
		if (typeof item !== 'string') continue;
		const equalIndex = item.indexOf('=');
		if (equalIndex <= 0) continue;
		const name = item.substring(0, equalIndex).trim();
		const semiIndex = item.indexOf(';');
		const value = item.substring(equalIndex + 1, semiIndex < 0 ? item.length : semiIndex).trim();
		if (!name || !value) continue;
		if (name === 'fid') cookies.fid = value;
		else if (name === '_uid' || name === 'UID') cookies._uid = value;
		else if (name === '_d') cookies._d = value;
		else if (name === 'vc3') cookies.vc3 = value;
		else if (name === 'uf') cookies.uf = value;
		else {
			cookies.extra = { ...(cookies.extra || {}), [name]: value };
		}
	}
}

/**
 * 新版签到网关路由
 *
 * 与参考实现 ChaoxingSignRoute 一致：签到相关请求实际发往 data-xxt 网关，
 * 但 HTTP Host 头仍保持 mobilelearn.chaoxing.com；网关 404 或网络异常时回退旧域名。
 */
const SIGN_ORIGIN_HOST = 'mobilelearn.chaoxing.com';
const SIGN_DATA_HOST = 'data-xxt.aichaoxing.com';
const SIGN_ROUTE_PATHS = [
	'/newsign/preSign',
	'/pptSign/stuSignajax',
	'/pptSign/analysis',
	'/pptSign/analysis2',
	'/v2/apis/active/getPPTActiveInfo',
	'/sign/stuSignajax',
	'/sign/preStuSign'
];

function shouldRouteToDataHost(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.hostname === SIGN_DATA_HOST) return true;
		if (parsed.hostname !== SIGN_ORIGIN_HOST) return false;
		return SIGN_ROUTE_PATHS.some((path) => parsed.pathname === path);
	} catch {
		return false;
	}
}

function replaceHostname(url: string, hostname: string): string {
	try {
		const parsed = new URL(url);
		parsed.hostname = hostname;
		return parsed.toString();
	} catch {
		return url;
	}
}

/** 对已解压的响应体做统一处理 */
function normalizeResponse(response: any): CxResponse {
	let buffer = Buffer.from(response.data as any);
	// axios 已解压时 body 不再是 gzip 魔数，这里只做兜底
	if (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
		try {
			buffer = zlib.gunzipSync(buffer);
		} catch {
			/* empty */
		}
	}
	return {
		status: response.status,
		data: buffer.toString('utf8'),
		headers: response.headers as Record<string, any>
	};
}

function sendAxios(
	url: string,
	options: CxRequestOptions,
	headers: Record<string, string>
): Promise<any> {
	return axios.request({
		url,
		method: options.method || 'GET',
		headers,
		params: options.params,
		data: options.data,
		// 以二进制读取，避免服务端未正确声明编码时出现乱码
		responseType: 'arraybuffer',
		maxRedirects: options.noRedirect ? 0 : 5,
		validateStatus: () => true,
		decompress: true,
		timeout: options.timeout || 20000
	});
}

/**
 * 原始请求：统一返回字符串，自动处理 gzip 与 302
 */
export async function cxRequest(url: string, options: CxRequestOptions = {}): Promise<CxResponse> {
	const headers: Record<string, string> = {
		'User-Agent': uaForUrl(url),
		...(options.headers || {})
	};
	// 真实浏览器/App 都会带语言头；只在伪装开启时补上，关闭时保持原有行为
	if (spoofClient && !headers['Accept-Language']) headers['Accept-Language'] = 'zh-CN,zh;q=0.9,en;q=0.8';

	if (!shouldRouteToDataHost(url)) {
		return normalizeResponse(await sendAxios(url, options, headers));
	}

	try {
		const parsed = new URL(url);
		const isDataHost = parsed.hostname === SIGN_DATA_HOST;
		const routedHeaders: Record<string, string> = { ...headers, Host: SIGN_ORIGIN_HOST };
		const routedUrl = isDataHost ? url : replaceHostname(url, SIGN_DATA_HOST);
		const fallbackUrl = isDataHost ? replaceHostname(url, SIGN_ORIGIN_HOST) : url;

		let response: any;
		try {
			response = await sendAxios(routedUrl, options, routedHeaders);
		} catch {
			// 网关不可达时回退旧域名（不带 Host 覆盖）
			const fallbackHeaders = { ...headers };
			delete fallbackHeaders.Host;
			return normalizeResponse(await sendAxios(fallbackUrl, options, fallbackHeaders));
		}
		if (response.status === 404) {
			const fallbackHeaders = { ...headers };
			delete fallbackHeaders.Host;
			return normalizeResponse(await sendAxios(fallbackUrl, options, fallbackHeaders));
		}
		return normalizeResponse(response);
	} catch {
		// URL 解析失败等情况按原样发送
		return normalizeResponse(await sendAxios(url, options, headers));
	}
}

/** 带 Cookie 的 GET */
export async function cxGet(
	url: string,
	cookies: Partial<ChaoxingCookies>,
	params?: Record<string, any>,
	extraHeaders?: Record<string, string>
): Promise<CxResponse> {
	const result = await cxRequest(url, {
		method: 'GET',
		params,
		headers: {
			Cookie: cookieSerialize(cookies),
			...(extraHeaders || {})
		}
	});
	mergeResponseCookies(cookies, result.headers);
	return result;
}

/** 带 Cookie 的 POST（表单） */
export async function cxPost(
	url: string,
	cookies: Partial<ChaoxingCookies>,
	data: string,
	extraHeaders?: Record<string, string>
): Promise<CxResponse> {
	const result = await cxRequest(url, {
		method: 'POST',
		data,
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
			Cookie: cookieSerialize(cookies),
			...(extraHeaders || {})
		}
	});
	mergeResponseCookies(cookies, result.headers);
	return result;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
