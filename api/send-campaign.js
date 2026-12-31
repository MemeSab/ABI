// Vercel Serverless Function: /api/send-campaign
// Protected by CAMPAIGN_SECRET — supports 'test', 'draft', and 'broadcast' modes via Resend.
import crypto from 'node:crypto';

function timingSafeMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) {
        return false;
    }
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function isAllowedOrigin(req) {
    const origin = (req.headers.origin || '').toLowerCase();
    const referer = (req.headers.referer || '').toLowerCase();
    const host = (req.headers.host || '').toLowerCase();
    const allowedHosts = new Set([
        'abigailstocks.com',
        'www.abigailstocks.com',
        host
    ].filter(Boolean));

    const checkUrl = (raw) => {
        try {
            const u = new URL(raw);
            return (
                (u.protocol === 'https:' || (u.protocol === 'http:' && u.hostname === 'localhost')) &&
                (allowedHosts.has(u.host) || u.host.endsWith('.vercel.app'))
            );
        } catch {
            return false;
        }
    };

    if (origin) return checkUrl(origin);
    if (referer) return checkUrl(referer);
    return false;
}

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');

    if (req.method !== 'POST') {
        res.setHeader('Allow', ['POST']);
        return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    if (!isAllowedOrigin(req)) {
        return res.status(403).json({ success: false, error: 'Forbidden origin.' });
    }

    try {
        const expectedSecret = process.env.CAMPAIGN_SECRET;
        const apiKey = process.env.RESEND_API_KEY;
        const segmentId = (process.env.RESEND_SEGMENT_ID || process.env.RESEND_AUDIENCE_ID || '').trim();
        const senderFrom = process.env.RESEND_FROM || 'Abigail Stocks <hello@abigailstocks.com>';

        if (!expectedSecret) {
            return res.status(500).json({ success: false, error: 'CAMPAIGN_SECRET is not configured in Vercel.' });
        }
        if (!apiKey) {
            return res.status(500).json({ success: false, error: 'RESEND_API_KEY is not configured in Vercel.' });
        }

        const {
            secret,
            mode,
            subject,
            name,
            html,
            text,
            testEmails,
            confirmBroadcast,
            scheduledAt
        } = req.body || {};

        if (!timingSafeMatch((secret || '').trim(), expectedSecret.trim())) {
            return res.status(401).json({ success: false, error: 'Incorrect Campaign Studio passphrase.' });
        }

        if (!['test', 'draft', 'broadcast'].includes(mode)) {
            return res.status(400).json({ success: false, error: 'Invalid mode. Use test, draft, or broadcast.' });
        }

        if (!subject || !html) {
            return res.status(400).json({ success: false, error: 'Subject and HTML content are required.' });
        }

        const cleanSubject = String(subject).replace(/[\r\n]/g, '').trim().slice(0, 200);
        if (!cleanSubject) {
            return res.status(400).json({ success: false, error: 'A valid subject line is required.' });
        }

        // 1. TEST MODE — send real formatted email to specific test recipient(s)
        if (mode === 'test') {
            const rawList = Array.isArray(testEmails)
                ? testEmails
                : String(testEmails || '').split(/[,;\n]+/);

            const recipients = rawList
                .map(e => e.trim())
                .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))
                .slice(0, 5);

            if (recipients.length === 0) {
                return res.status(400).json({ success: false, error: 'Please enter at least one valid test email address.' });
            }

            const testHtml = html.replaceAll('{{UNSUBSCRIBE_URL}}', 'https://abigailstocks.com/podcast');
            const testText = (text || '').replaceAll('{{UNSUBSCRIBE_URL}}', 'https://abigailstocks.com/podcast');

            const response = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    from: senderFrom,
                    to: recipients,
                    reply_to: 'hello@abigailstocks.com',
                    subject: `[TEST] ${cleanSubject}`,
                    html: testHtml,
                    text: testText || undefined
                })
            });

            const data = await response.json();
            if (!response.ok) {
                return res.status(response.status).json({ success: false, error: data.message || 'Resend test email failed.' });
            }

            return res.status(200).json({
                success: true,
                mode: 'test',
                recipients,
                id: data.id,
                message: `Test email sent to ${recipients.join(', ')}`
            });
        }

        // 2. DRAFT OR LIVE BROADCAST MODE — create Resend Broadcast for Strive Podcast Subscribers
        if (!segmentId) {
            return res.status(500).json({ success: false, error: 'RESEND_SEGMENT_ID is not configured in Vercel.' });
        }

        if (mode === 'broadcast' && confirmBroadcast !== true) {
            return res.status(400).json({ success: false, error: 'Explicit broadcast confirmation is required.' });
        }

        const broadcastHtml = html.replaceAll('{{UNSUBSCRIBE_URL}}', '{{{RESEND_UNSUBSCRIBE_URL}}}');
        const broadcastText = (text || '').replaceAll('{{UNSUBSCRIBE_URL}}', '{{{RESEND_UNSUBSCRIBE_URL}}}');

        const broadcastPayload = {
            segment_id: segmentId,
            from: senderFrom,
            reply_to: 'hello@abigailstocks.com',
            name: (name || cleanSubject).slice(0, 120),
            subject: cleanSubject,
            html: broadcastHtml
        };

        if (broadcastText) {
            broadcastPayload.text = broadcastText;
        }

        if (mode === 'broadcast') {
            broadcastPayload.send = true;
            if (scheduledAt && String(scheduledAt).trim()) {
                broadcastPayload.scheduled_at = String(scheduledAt).trim();
            }
        }

        const response = await fetch('https://api.resend.com/broadcasts', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(broadcastPayload)
        });

        const data = await response.json();
        if (!response.ok) {
            return res.status(response.status).json({ success: false, error: data.message || 'Resend Broadcast request failed.' });
        }

        const broadcastId = data.id;
        return res.status(200).json({
            success: true,
            mode,
            id: broadcastId,
            dashboardUrl: broadcastId ? `https://resend.com/broadcasts/${broadcastId}` : 'https://resend.com/broadcasts',
            message: mode === 'draft'
                ? 'Draft created in Resend Broadcasts! You can inspect or send it anytime.'
                : 'Live broadcast queued in Resend for Strive Podcast Subscribers!'
        });
    } catch (err) {
        console.error('Campaign API error:', err);
        return res.status(500).json({ success: false, error: err.message || 'Internal Server Error' });
    }
}
