import PostalMime from 'postal-mime';

interface Env {
	// WAHA endpoint, as a secret: either the base URL
	// (https://api-wa.example.com) or the full sendText URL
	// (https://api-wa.example.com/api/sendText). Both are accepted.
	WA_API_URL: string;
	WA_API_KEY: string;
	// Personal destination number as a secret: "62812..." , "+62 812-...",
	// or a full WAHA chatId "62812...@c.us" are all accepted.
	WA_CHAT_ID: string;
	WA_SESSION?: string;
	ALLOWED_HOST_SUFFIX?: string;
	REQUIRE_DKIM_PASS?: string;
}

// Cloudflare Access one-time-code emails always come from this address.
const ACCESS_SENDER = 'noreply@notify.cloudflare.com';
const ACCESS_SENDER_DOMAIN = 'notify.cloudflare.com';

export interface AccessCode {
	hostname: string;
	code: string;
	expiresMinutes: number;
}

export default {
	// Plain health check so a deploy can be verified from the workers.dev URL.
	async fetch(): Promise<Response> {
		return new Response('emailparser-access-cf: ok\n', {
			headers: { 'content-type': 'text/plain' },
		});
	},

	async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
		if (!env.WA_API_URL || !env.WA_API_KEY || !env.WA_CHAT_ID) {
			console.error('Missing WAHA configuration');
			return;
		}

		try {
			const email = await new PostalMime().parse(message.raw);

			const sender = (email.from?.address || '').toLowerCase();
			if (sender !== ACCESS_SENDER) {
				console.log(`Ignored email: unexpected sender domain ${sender.split('@')[1] || '(none)'}`);
				return;
			}

			if (env.REQUIRE_DKIM_PASS !== 'false' && !hasPassingAuth(email.headers || [])) {
				console.log('Ignored email: no passing DKIM/DMARC result for notify.cloudflare.com');
				return;
			}

			const access = parseAccessCode(email.subject || '', email.text || '', email.html || '');
			if (!access) {
				console.log('Ignored email: not a Cloudflare Access login code email');
				return;
			}

			const suffix = (env.ALLOWED_HOST_SUFFIX || '').trim().toLowerCase();
			if (suffix && access.hostname !== suffix && !access.hostname.endsWith(`.${suffix}`)) {
				console.log(`Ignored email: hostname ${access.hostname} outside allowed suffix`);
				return;
			}

			const sentAt = email.date ? new Date(email.date) : null;
			const text = formatWhatsAppMessage(access, sentAt);
			await sendToWhatsApp(env, text);
		} catch (error) {
			// Never log the email body or the code itself.
			console.error('Error parsing email or sending to WhatsApp:', error instanceof Error ? error.message : 'unknown error');
		}
	},
};

/**
 * Extract hostname + one-time code from a Cloudflare Access email.
 *
 * Sample text part:
 *   Your Cloudflare Access code
 *
 *   123456
 *
 *   This code expires after 10 minutes or if you request a new code.
 *   Prefer not to use the code?
 *   Finish logging in to app.example.com below.
 *   <magic login link>
 *
 * The magic login link is deliberately never extracted or forwarded:
 * whoever opens it is logged in immediately, no code entry needed.
 */
export function parseAccessCode(subject: string, text: string, html: string): AccessCode | null {
	const subjectMatch = subject.trim().match(/^Cloudflare Access login code for ([a-z0-9][a-z0-9.-]*[a-z0-9])$/i);
	if (!subjectMatch) return null;
	const hostname = subjectMatch[1].toLowerCase();

	const fromText = extractFromBody(text);
	const fromHtml = fromText ? null : extractFromBody(htmlToText(html));
	const found = fromText || fromHtml;
	if (!found) return null;

	// Cross-check: the hostname named in the body must match the subject.
	if (found.hostname && found.hostname !== hostname) return null;

	return { hostname, code: found.code, expiresMinutes: found.expiresMinutes };
}

function extractFromBody(body: string): { code: string; hostname?: string; expiresMinutes: number } | null {
	if (!body) return null;

	// Anchored patterns only, so unrelated numbers (zip codes, years in the
	// footer, ...) can never be mistaken for the code.
	const codeMatch =
		body.match(/Your Cloudflare Access code\s+(\d{4,8})\b/) ||
		body.match(/Your login code:\s*(\d{4,8})\b/);
	if (!codeMatch) return null;

	const hostMatch = body.match(/Finish logging in to ([a-z0-9][a-z0-9.-]*[a-z0-9]) below/i);
	const expiryMatch = body.match(/expires after (\d+) minutes/i);

	return {
		code: codeMatch[1],
		hostname: hostMatch ? hostMatch[1].toLowerCase() : undefined,
		expiresMinutes: expiryMatch ? parseInt(expiryMatch[1], 10) : 10,
	};
}

/**
 * True when an Authentication-Results (or ARC-Authentication-Results) header
 * shows DKIM or DMARC passing for notify.cloudflare.com. The original DKIM
 * signature survives Gmail auto-forwarding, so this still passes on the
 * Gmail -> Email Routing path, while a spoofed email sent straight to the
 * routing address does not.
 */
export function hasPassingAuth(headers: Array<{ key: string; value: string }>): boolean {
	for (const header of headers) {
		const key = header.key.toLowerCase();
		if (key !== 'authentication-results' && key !== 'arc-authentication-results') continue;
		const value = header.value.toLowerCase();
		const dkimPass =
			value.includes('dkim=pass') &&
			(value.includes(`header.i=@${ACCESS_SENDER_DOMAIN}`) ||
				value.includes(`header.d=${ACCESS_SENDER_DOMAIN}`) ||
				value.includes(`header.i=${ACCESS_SENDER}`));
		const dmarcPass = value.includes('dmarc=pass') && value.includes(`header.from=${ACCESS_SENDER_DOMAIN}`);
		if (dkimPass || dmarcPass) return true;
	}
	return false;
}

export function formatWhatsAppMessage(access: AccessCode, sentAt: Date | null, now: Date = new Date()): string {
	// WhatsApp markup: *bold*, _italic_, ```monospace```.
	let message =
		`🔐 *Cloudflare Access*\n` +
		`Host: ${access.hostname}\n` +
		`Kode: \`\`\`${access.code}\`\`\``;

	if (sentAt && !Number.isNaN(sentAt.getTime())) {
		const expiresAt = new Date(sentAt.getTime() + access.expiresMinutes * 60_000);
		const expiryWib = new Intl.DateTimeFormat('id-ID', {
			timeZone: 'Asia/Jakarta',
			hour: '2-digit',
			minute: '2-digit',
			hour12: false,
		}).format(expiresAt);
		message +=
			expiresAt.getTime() > now.getTime()
				? `\n_Berlaku ±${access.expiresMinutes} menit, sampai ${expiryWib} WIB. Jangan bagikan kode ini._`
				: `\n_⚠️ Kode ini mungkin sudah kedaluwarsa (batas ${expiryWib} WIB). Minta kode baru bila gagal._`;
	} else {
		message += `\n_Berlaku ±${access.expiresMinutes} menit. Jangan bagikan kode ini._`;
	}

	return message;
}

function htmlToText(html: string): string {
	if (!html) return '';
	return html
		.replace(/<style[\s\S]*?<\/style>/gi, ' ')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/p>|<\/div>|<\/li>|<\/tr>|<\/td>/gi, '\n')
		.replace(/<[^>]*>/g, ' ')
		.replace(/&nbsp;/g, ' ')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&')
		.replace(/[ \t]+/g, ' ');
}

/** Accept WA_API_URL as base URL or full .../api/sendText endpoint. */
export function resolveSendTextUrl(apiUrl: string): string {
	const trimmed = apiUrl.trim().replace(/\/+$/, '');
	return trimmed.endsWith('/api/sendText') ? trimmed : `${trimmed}/api/sendText`;
}

/** Accept "62812...", "+62 812-...", or a full "62812...@c.us" chatId. */
export function normalizeChatId(value: string): string | null {
	const trimmed = value.trim();
	if (/^\d+@(c\.us|g\.us)$/.test(trimmed)) return trimmed;
	const digits = trimmed.replace(/\D/g, '');
	if (digits.length < 8 || digits.length > 15) return null;
	return `${digits}@c.us`;
}

async function sendToWhatsApp(env: Env, text: string) {
	const chatId = normalizeChatId(env.WA_CHAT_ID);
	if (!chatId) {
		console.error('WA_CHAT_ID is not a valid phone number or chatId');
		return;
	}

	const response = await fetch(resolveSendTextUrl(env.WA_API_URL), {
		method: 'POST',
		headers: {
			accept: 'application/json',
			'X-Api-Key': env.WA_API_KEY,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			chatId,
			text,
			session: env.WA_SESSION || 'default',
		}),
	});

	if (!response.ok) {
		// Status only: never echo anything that could contain the code.
		console.error(`WAHA API error: ${response.status} ${response.statusText}`);
	}
}
