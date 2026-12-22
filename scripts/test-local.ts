import PostalMime from 'postal-mime';
import * as fs from 'fs';
import * as path from 'path';
import { parseAccessCode, hasPassingAuth, formatWhatsAppMessage, resolveSendTextUrl, normalizeChatId } from '../src/index';

let failures = 0;
function check(label: string, ok: boolean) {
	console.log(`${ok ? '✅' : '❌'} ${label}`);
	if (!ok) failures++;
}

async function test() {
	// --- Synthetic checks (fake code, no real email needed) ---
	const textBody = [
		'Your Cloudflare Access code',
		'',
		'123456',
		'',
		'This code expires after 10 minutes or if you request a new code.',
		'Prefer not to use the code?',
		'Finish logging in to app.example.com below.',
		'https://example.cloudflareaccess.com/cdn-cgi/access/verify-code?token=SECRET',
	].join('\n');
	const parsed = parseAccessCode('Cloudflare Access login code for app.example.com', textBody, '');
	check('synthetic text: hostname + code + expiry extracted',
		parsed?.hostname === 'app.example.com' && parsed?.code === '123456' && parsed?.expiresMinutes === 10);

	const htmlOnly = parseAccessCode(
		'Cloudflare Access login code for app.example.com',
		'',
		'<html><body><p>Your login code: 654321</p><p>This code expires after 10 minutes</p></body></html>',
	);
	check('synthetic HTML fallback: code extracted', htmlOnly?.code === '654321');

	check('non-Access subject rejected',
		parseAccessCode('Tunnel x is now degraded', textBody, '') === null);
	check('subject/body hostname mismatch rejected',
		parseAccessCode('Cloudflare Access login code for evil.example.com', textBody, '') === null);
	check('footer numbers are not mistaken for the code',
		parseAccessCode('Cloudflare Access login code for app.example.com',
			'Copyright Cloudflare, 101 Townsend Street, San Francisco, CA 94107', '') === null);

	check('DKIM pass for notify.cloudflare.com accepted', hasPassingAuth([
		{ key: 'authentication-results', value: 'mx.google.com; dkim=pass header.i=@notify.cloudflare.com; dmarc=pass header.from=notify.cloudflare.com' },
	]));
	check('spoofed auth results rejected', !hasPassingAuth([
		{ key: 'authentication-results', value: 'mx.google.com; dkim=fail header.i=@notify.cloudflare.com; dmarc=fail header.from=notify.cloudflare.com' },
	]));

	const message = formatWhatsAppMessage(
		{ hostname: 'app.example.com', code: '123456', expiresMinutes: 10 },
		new Date(),
	);
	check('WhatsApp message contains code but never a login link',
		message.includes('123456') && !message.includes('http'));

	check('WA_API_URL base and full endpoint both resolve',
		resolveSendTextUrl('https://api-wa.example.com') === 'https://api-wa.example.com/api/sendText' &&
		resolveSendTextUrl('https://api-wa.example.com/api/sendText') === 'https://api-wa.example.com/api/sendText' &&
		resolveSendTextUrl('https://api-wa.example.com/api/sendText/') === 'https://api-wa.example.com/api/sendText');
	check('destination number normalized to chatId',
		normalizeChatId('6281234567890') === '6281234567890@c.us' &&
		normalizeChatId('+62 812-3456-7890') === '6281234567890@c.us' &&
		normalizeChatId('6281234567890@c.us') === '6281234567890@c.us' &&
		normalizeChatId('123') === null);

	// --- Real .eml sample, when provided ---
	const emlPath = process.argv[2];
	if (emlPath) {
		if (!fs.existsSync(emlPath)) {
			console.error(`Error: Could not find email file at ${emlPath}`);
			process.exit(1);
		}
		console.log(`\nReading email from: ${path.basename(emlPath)}`);
		const email = await new PostalMime().parse(fs.readFileSync(emlPath));
		console.log('Subject:', email.subject);
		console.log('From:', email.from?.address);
		console.log('Has text part:', !!email.text, '| Has html part:', !!email.html);

		const access = parseAccessCode(email.subject || '', email.text || '', email.html || '');
		// Masked on purpose: a real code should not land in terminal logs.
		console.log('Extracted:', access
			? { hostname: access.hostname, code: '••••••', expiresMinutes: access.expiresMinutes }
			: null);
		check('sample .eml: code extracted', !!access && /^\d{4,8}$/.test(access.code));
		check('sample .eml: sender is noreply@notify.cloudflare.com',
			email.from?.address?.toLowerCase() === 'noreply@notify.cloudflare.com');
		check('sample .eml: DKIM/DMARC pass present', hasPassingAuth(email.headers || []));
	} else {
		console.log('\nUsage: npm run test:local -- /path/to/sample.eml   (synthetic checks above already ran)');
	}

	if (failures > 0) {
		console.error(`\n${failures} check(s) failed`);
		process.exit(1);
	}
	console.log('\nAll checks passed');
}

test().catch((e) => {
	console.error(e);
	process.exit(1);
});
