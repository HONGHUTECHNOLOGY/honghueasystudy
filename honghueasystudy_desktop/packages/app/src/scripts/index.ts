import { CXPhoneLoginScript, CXUnitLoginScript } from './automation/wk/cx';
import { SigninAutoScript } from './automation/wk/signin';
import { ZHSPhoneLoginScript, ZHSUnitLoginScript } from './automation/wk/zhs';
import { ICVELoginScript } from './automation/wk/icve';
import { ZJYLoginScript } from './automation/wk/zjy';
import { ChinahrtLoginScript } from './automation/wk/chinahrt';
import { FIFLoginScript } from './automation/wk/fifedu';
import { NewPageScript } from './automation/common';

export const AutomationScripts = [
	CXPhoneLoginScript,
	CXUnitLoginScript,
	SigninAutoScript,
	ZHSPhoneLoginScript,
	ZHSUnitLoginScript,
	ZJYLoginScript,
	ChinahrtLoginScript,
	ICVELoginScript,
	FIFLoginScript,
	NewPageScript
];
