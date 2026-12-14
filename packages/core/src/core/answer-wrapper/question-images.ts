/**
 * 题目图片 → 多模态消息段
 *
 * 为什么必须走 `image_url`：
 *
 * 超星这类平台的公式题、图片题，题干和选项在 DOM 里只有一个 `<img>`，文字层只剩
 * 一段图片地址。以前把 base64 当**纯文本**塞进 prompt —— 文本模型根本看不到图，
 * 视觉模型也只是看到一串 base64。于是一道「全是图片」的题发给模型的内容是：
 *
 *     题目：
 *     选项：
 *     A
 *     B
 *     C
 *     D
 *
 * 题干被 URL 清洗挤空，几千 token 的 base64 全是噪音，AI 只能瞎猜。
 *
 * 这里改成标准的 OpenAI 多模态结构（`image_url` 段），并把题干里那段没意义的
 * 图片地址换成「［图片N］」占位符，让模型能把图片和「哪一处」对上。
 */

/** 与 `[图片N]` 写法保持一致的占位符（全角方括号，避免和 markdown 链接冲突） */
export function questionImagePlaceholder(index: number): string {
	return `［图片${index}］`;
}

/** 已解析成功的题目图片 */
export interface ResolvedQuestionImage {
	/** 原始地址，用来在题干里替换成占位符 */
	url: string;
	/** `data:image/...;base64,...` */
	dataUrl: string;
	/** 1 起的编号，与题干里的「［图片N］」一一对应 */
	index: number;
}

/**
 * 把解析结果和原始地址配对
 *
 * 解析器返回两种形状都接受：
 * - 与入参等长（失败位是 undefined/null）—— 编号最准，宿主应该用这种；
 * - 只含成功项（旧行为）—— 按「从头开始一一对应」尽力配对。
 */
export function collectResolvedImages(
	urls: string[],
	resolved: (string | null | undefined)[] | undefined
): ResolvedQuestionImage[] {
	if (!Array.isArray(resolved) || resolved.length === 0 || urls.length === 0) return [];
	const out: ResolvedQuestionImage[] = [];
	const limit = Math.min(urls.length, resolved.length);
	for (let i = 0; i < limit; i++) {
		const dataUrl = resolved[i];
		if (!dataUrl || typeof dataUrl !== 'string') continue;
		out.push({ url: urls[i], dataUrl, index: out.length + 1 });
	}
	return out;
}

/**
 * 把题目图片拼进最后一条 user 消息
 *
 * 题干里的图片地址替换成「［图片N］」，图片本体作为 `image_url` 段追加在后面。
 * 返回附加成功的张数（0 表示没有可用图片，调用方不必重试）。
 */
export function attachQuestionImages(
	requestData: any,
	originalUrls: string[],
	resolved: (string | null | undefined)[] | undefined,
	options?: {
		/**
		 * 整题已合并成一张卡片时置 true：文本里所有原图地址统一抹成 `[图片]`，
		 * 不再给第一张标「［图片1］」—— 那张「图1」其实就是卡片本身，标出来反而误导。
		 */
		flatPlaceholders?: boolean;
		/** 附在题干末尾的一句说明（例如告诉模型「多图已合并成整题截图」） */
		note?: string;
	}
): number {
	const messages = requestData?.messages;
	if (!Array.isArray(messages)) return 0;

	const images = collectResolvedImages(originalUrls, resolved);
	if (images.length === 0) return 0;

	let target: any;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i] && messages[i].role === 'user') {
			target = messages[i];
			break;
		}
	}
	if (!target) return 0;

	/** 用 split/join：同一张图可能在题干里出现多次，replace 只换第一处 */
	const withPlaceholders = (text: string) => {
		let out = text;
		if (!options?.flatPlaceholders) {
			for (const img of images) {
				if (!img.url) continue;
				out = out.split(img.url).join(questionImagePlaceholder(img.index));
			}
		}
		/** 没解析出来的图（下载失败/超预算）也把地址抹掉，别把裸 URL 当题干发给模型 */
		for (const url of originalUrls) {
			if (!url || !out.includes(url)) continue;
			out = out.split(url).join('[图片]');
		}
		if (options?.note) out = `${out}\n${options.note}`;
		return out;
	};

	const imageParts = images.map((img) => ({ type: 'image_url', image_url: { url: img.dataUrl } }));

	if (Array.isArray(target.content)) {
		const textPart = target.content.find(
			(part: any) => part && part.type === 'text' && typeof part.text === 'string'
		);
		if (textPart) textPart.text = withPlaceholders(textPart.text);
		else target.content.unshift({ type: 'text', text: questionImagePlaceholder(1) });
		target.content.push(...imageParts);
	} else {
		target.content = [{ type: 'text', text: withPlaceholders(String(target.content ?? '')) }, ...imageParts];
	}

	return images.length;
}

/**
 * 把答案里的「［图片N］」/「[图片N]」还原成对应的图片 URL
 *
 * 模型看到选项是「［图片1］」时，可能把占位符原样当答案返回；
 * 卷面选项文本里存的却是图片 URL（见 `extractTextWithImages`），
 * 不还原就会匹配失败。还原后纯图片选项也能按文本命中。
 *
 * 只处理与 `attachQuestionImages` 实际附加成功的图片同编号的占位符，
 * 返回还原次数（0 表示没有可还原内容）。
 */
export function restoreQuestionImagePlaceholders(
	results: { answer?: string }[],
	originalUrls: string[],
	resolved: (string | null | undefined)[] | undefined
): number {
	const images = collectResolvedImages(originalUrls, resolved);
	if (images.length === 0) return 0;
	const urlByIndex = new Map<number, string>();
	for (const img of images) urlByIndex.set(img.index, img.url);
	let restored = 0;
	for (const item of results || []) {
		if (!item || typeof item.answer !== 'string') continue;
		const next = item.answer.replace(/[［\[]\s*图片\s*(\d+)\s*[］\]]/g, (match, num) => {
			const url = urlByIndex.get(Number(num));
			if (!url) return match;
			restored++;
			return url;
		});
		if (next !== item.answer) item.answer = next;
	}
	return restored;
}

/**
 * 去掉消息里的图片段（模型不支持多模态时的降级重发）
 *
 * 只删 `image_url` / `image` 段，文字（含「［图片N］」占位符）保留 ——
 * 至少还告诉模型「这题有图」，不至于把题目当成完全空白。
 */
export function stripQuestionImages(messages: any[]): number {
	let removed = 0;
	for (const msg of messages || []) {
		if (!msg || !Array.isArray(msg.content)) continue;
		const kept = msg.content.filter((part: any) => {
			const isImage = part && (part.type === 'image_url' || part.type === 'image');
			if (isImage) removed++;
			return !isImage;
		});
		if (kept.length === msg.content.length) continue;
		/** 只剩一段文字时收回字符串形式，兼容只吃字符串的网关 */
		msg.content = kept.length === 0 ? '' : kept.length === 1 && kept[0]?.type === 'text' ? kept[0].text : kept;
	}
	return removed;
}
