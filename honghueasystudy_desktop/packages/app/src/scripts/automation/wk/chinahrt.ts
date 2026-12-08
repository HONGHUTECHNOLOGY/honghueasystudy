import { Page } from 'playwright-core';
import { breakVerifyCode } from '../../utils';
import { AutomationScript } from '../../script';
import { getAutomationOverlay } from '../../../worker/automation-overlay';

/** 登录页：hash 路由，必须带 hash 直接进，否则落到首页不会弹登录框 */
const LOGIN_URL = 'https://gp.chinahrt.com/index.html#/vuelogin';

/** OCR 识别验证码时的胶囊提示（与智慧树登录一致：识别期间整块覆盖层转静态蓝） */
const CAPTCHA_TIP_SOURCE = 'chinahrt-login-ocr';
const CAPTCHA_TIP_MESSAGE = 'OCR 识别中，无需操作';

const ACCOUNT_INPUT = 'input[placeholder="账号"]';
const PASSWORD_INPUT = 'input[placeholder="密码"]';
const CAPTCHA_INPUT = 'input[placeholder="验证码"]';
/** 图形验证码：`/gp6/system/manager/kaptcha?d=...`，80×37 */
const CAPTCHA_IMAGE = 'img[src*="kaptcha"]';
const LOGIN_BUTTON = 'button.logbtn';
/** 验证码看不清时点它换一张 */
const REFRESH_CAPTCHA_TEXT = '换一张';

type OcrOptions = {
	ocrApiUrl?: string;
	ocrApiImageKey?: string;
};

export const ChinahrtLoginScript = new AutomationScript(
	{
		username: {
			label: '账号',
			value: '',
			type: 'text',
			required: true,
			placeholder: '请输入账号'
		},
		password: {
			label: '密码',
			value: '',
			type: 'password',
			required: true,
			placeholder: '请输入密码'
		}
	},
	{
		name: '继续教育-账号密码登录',
		icon: 'https://gp.chinahrt.com/',
		async run(page, configs, options?: OcrOptions) {
			try {
				await page.goto(LOGIN_URL);
				await page.waitForTimeout(1500);

				/**
				 * 已经登录过就别再动表单
				 *
				 * 已登录时平台会把 `#/vuelogin` 直接重定向到课程列表，
				 * 这时候再填一遍反而把刚建立好的会话搅乱。
				 */
				if (!(await isNotLogin(page))) return;

				await page.fill(ACCOUNT_INPUT, configs.username);
				await page.fill(PASSWORD_INPUT, configs.password);

				await login(page, options);
			} catch (err) {
				ChinahrtLoginScript.emit('script-error', String(err));
			}
		}
	}
);

/**
 * 提交表单，最多试 3 次
 *
 * 图形验证码只能靠 OCR，识别错了服务端会判「验证码错误」。这时点「换一张」换图重来，
 * 比直接失败好 —— 4 位字母数字混排，单次识别率不算高。
 * 但只有「验证码」类的错误才值得重试：账号密码错，重试多少次都一样。
 */
async function login(page: Page, options?: OcrOptions) {
	const maxTry = 3;

	for (let attempt = 1; attempt <= maxTry; attempt++) {
		try {
			await fillCaptcha(page, options);
		} catch (err) {
			/**
			 * 验证码搞不定（没装识别模块 / 识别服务不可用）时交给用户手动
			 *
			 * 只把错误抛出去，用户看到的只是一句红字，页面上什么都没发生 ——
			 * 他不知道要自己去填验证码再点登录。所以这里改成：提示 + 保持流光等待，
			 * 用户填完点「登录」、登录成功就正常结束。
			 */
			const reason = err instanceof Error ? err.message : String(err);
			ChinahrtLoginScript.emit(
				'script-error',
				`${reason}。请手动输入验证码并点击「登录」，完成后会自动继续。`
			);

			await waitLoggedIn(page, 3 * 60 * 1000);
			if (!(await isNotLogin(page))) return;

			throw new Error(reason);
		}

		await page.click(LOGIN_BUTTON, { timeout: 10 * 1000 }).catch(() => undefined);
		await waitLoggedIn(page);

		if (!(await isNotLogin(page))) return;

		const message = await readErrorMessage(page);
		if (attempt < maxTry && /验证码/.test(message)) {
			await refreshCaptcha(page);
			continue;
		}

		throw new Error(message || '登录失败，请检查账号密码');
	}
}

/**
 * 是否还没登录
 *
 * 两个判据取「或」：跳出了 `vuelogin`，或者已经拿到 `jwtToken`。
 * 只看 URL 会在「接口已成功、前端还没跳转」的那一两秒误判成失败，
 * 于是又去点一次登录，把刚建好的会话顶掉。
 */
async function isNotLogin(page: Page) {
	const signed = await page
		.evaluate(() => !!sessionStorage.getItem('jwtToken') || !location.hash.includes('vuelogin'))
		.catch(() => false);

	return !signed;
}

/** 等登录结果：跳转和发 token 是两条独立的路径，谁先到都算 */
async function waitLoggedIn(page: Page, timeout = 15 * 1000) {
	await page
		.waitForFunction(
			() => !location.hash.includes('vuelogin') || !!sessionStorage.getItem('jwtToken'),
			{},
			{ timeout }
		)
		.catch(() => undefined);
}

/** 用 OCR 填图形验证码 */
async function fillCaptcha(page: Page, options?: OcrOptions) {
	const image = await page.$(CAPTCHA_IMAGE);
	const input = await page.$(CAPTCHA_INPUT);

	/** 平台改版去掉验证码了：不填，别因为找不到元素就卡住 */
	if (!image || !input) return;

	if (!options?.ocrApiUrl || !options?.ocrApiImageKey) {
		throw new Error('未配置验证码识别服务，请手动输入验证码');
	}

	/**
	 * 识别期间显示胶囊提示并转静态蓝
	 *
	 * 截图 + OCR + 回填要一两秒，页面上没有任何反馈时用户不知道程序在干什么，
	 * 容易自己动手把验证码改了。和智慧树登录一样挂一个常显来源：
	 * 底部胶囊显示「OCR 识别中，无需操作」，同时暂停流光的大面积动画，
	 * 把渲染让给识别。识别结束（成功/失败/异常）都熄灭。
	 */
	const overlay = getAutomationOverlay(page.context());
	overlay?.setSourceActive(CAPTCHA_TIP_SOURCE, CAPTCHA_TIP_MESSAGE, true, { steady: true });
	try {
		await breakVerifyCode(page, image, input, {
			ocrApiUrl: options.ocrApiUrl,
			ocrApiImageKey: options.ocrApiImageKey
		});
	} finally {
		overlay?.setSourceActive(CAPTCHA_TIP_SOURCE, '', false);
	}
}

/** 点「换一张」换掉验证码图片 */
async function refreshCaptcha(page: Page) {
	await page
		.evaluate((text) => {
			const el = Array.from(document.querySelectorAll('div,span,a')).find(
				(item) => (item.textContent || '').trim() === text
			);
			(el as HTMLElement | undefined)?.click();
		}, REFRESH_CAPTCHA_TEXT)
		.catch(() => undefined);

	await page.waitForTimeout(800);
}

/**
 * 读登录失败的提示
 *
 * 平台用的 Element UI：账号密码错是表单下方的 `.el-form-item__error`，
 * 验证码错是右上角的 `.el-message`。两处都读一遍，谁有内容用谁。
 */
async function readErrorMessage(page: Page) {
	const texts = await page
		.evaluate(() =>
			Array.from(
				document.querySelectorAll('.el-message__content, .el-form-item__error, .el-message-box__message')
			)
				.map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
				.filter(Boolean)
		)
		.catch(() => [] as string[]);

	return texts.join('；');
}
