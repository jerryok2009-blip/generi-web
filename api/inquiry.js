'use strict';

/**
 * 제너리 홈페이지 문의 접수 API (Vercel Node 서버리스 함수)
 *
 * POST /api/inquiry
 * Body(JSON): { name, contact, email, topic, message, company_website(honeypot), agree }
 *
 * 처리 순서(각 단계는 독립적이며, 한 단계가 실패해도 다음 단계를 계속 시도한다):
 *   1) DB 저장  : DATABASE_URL 이 있으면 Neon(PostgreSQL) inquiries 테이블에 insert
 *   2) 메일 발송: RESEND_API_KEY → Resend / SMTP_* → nodemailer / 둘 다 없으면 FormSubmit AJAX
 *
 * 응답: { ok, stored, emailed, message }
 *   - stored 또는 emailed 중 하나라도 성공하면 ok:true
 *   - 둘 다 실패하면 ok:false + 직접 메일 안내
 *
 * 비밀값(환경변수 값)은 로그·응답에 절대 남기지 않는다.
 */

const RECIPIENT = 'sales@generi.cloud';

const LIMITS = {
  name: 100,
  contact: 100,
  email: 200,
  topic: 100,
  message: 5000,
};

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

/** 에러 로그용: 비밀값이 섞일 수 있는 message 대신 코드/이름만 남긴다. */
function safeErrorLabel(err) {
  if (!err) return 'unknown';
  return String(err.code || err.name || 'error');
}

function asTrimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

async function readJsonBody(req) {
  // Vercel 런타임이 이미 파싱해 둔 경우
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    return JSON.parse(req.body);
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function validate(input) {
  const errors = [];
  const required = [
    ['name', '이름을'],
    ['contact', '연락처를'],
    ['topic', '문의 주제를'],
    ['message', '문의 내용을'],
  ];
  for (const [field, label] of required) {
    if (!input[field]) errors.push(`${label} 입력해 주세요.`);
  }
  for (const [field, limit] of Object.entries(LIMITS)) {
    if (input[field] && input[field].length > limit) {
      errors.push(`${field} 항목이 너무 깁니다. (최대 ${limit}자)`);
    }
  }
  if (input.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) {
    errors.push('이메일 형식이 올바르지 않습니다.');
  }
  return errors;
}

function buildMailText(input) {
  return [
    '제너리 홈페이지에서 새 문의가 접수되었습니다.',
    '',
    `이름: ${input.name}`,
    `연락처: ${input.contact}`,
    `이메일: ${input.email || '(미입력)'}`,
    `문의 주제: ${input.topic}`,
    '',
    '문의 내용:',
    input.message,
  ].join('\n');
}

function buildSubject(input) {
  return `[제너리 홈페이지 문의] ${input.topic} - ${input.name}`;
}

/** 1단계: Neon DB 저장. DATABASE_URL 이 없으면 false(미시도). */
async function storeInquiry(input) {
  if (!process.env.DATABASE_URL) return false;
  const { neon } = require('@neondatabase/serverless');
  const sql = neon(process.env.DATABASE_URL);
  await sql`
    CREATE TABLE IF NOT EXISTS inquiries (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      contact TEXT NOT NULL,
      email TEXT,
      topic TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  await sql`
    INSERT INTO inquiries (name, contact, email, topic, message)
    VALUES (${input.name}, ${input.contact}, ${input.email || null}, ${input.topic}, ${input.message})
  `;
  return true;
}

async function sendViaResend(input) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: process.env.MAIL_FROM || 'onboarding@resend.dev',
      to: [RECIPIENT],
      subject: buildSubject(input),
      text: buildMailText(input),
      ...(input.email ? { reply_to: input.email } : {}),
    }),
  });
  if (!res.ok) throw new Error(`resend_http_${res.status}`);
  return true;
}

async function sendViaSmtp(input) {
  const nodemailer = require('nodemailer');
  const port = Number(process.env.SMTP_PORT || 587);
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
  await transporter.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to: RECIPIENT,
    subject: buildSubject(input),
    text: buildMailText(input),
    ...(input.email ? { replyTo: input.email } : {}),
  });
  return true;
}

async function sendViaFormSubmit(input) {
  const res = await fetch(`https://formsubmit.co/ajax/${RECIPIENT}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      name: input.name,
      contact: input.contact,
      email: input.email || '',
      topic: input.topic,
      message: input.message,
      _subject: buildSubject(input),
      _template: 'table',
      _captcha: 'false',
    }),
  });
  if (!res.ok) throw new Error(`formsubmit_http_${res.status}`);
  // FormSubmit은 { success: "true" | "false", message: "..." } 형태로 응답한다.
  // 첫 문의 시에는 활성화 메일이 발송되며 success가 false일 수 있다.
  const data = await res.json().catch(() => null);
  if (data && String(data.success).toLowerCase() === 'false') {
    throw new Error('formsubmit_not_activated_or_rejected');
  }
  return true;
}

/** 2단계: 환경변수 구성에 따라 메일 경로를 골라 발송한다. */
async function sendMail(input) {
  if (process.env.RESEND_API_KEY) return sendViaResend(input);
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return sendViaSmtp(input);
  }
  return sendViaFormSubmit(input);
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'POST, OPTIONS');
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, {
      ok: false,
      stored: false,
      emailed: false,
      message: 'POST 요청만 지원합니다.',
    });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (_) {
    sendJson(res, 400, {
      ok: false,
      stored: false,
      emailed: false,
      message: '요청 형식이 올바르지 않습니다.',
    });
    return;
  }

  // Honeypot: 사람에게는 보이지 않는 칸이 채워졌으면 봇으로 보고 조용히 성공 응답만 한다.
  if (asTrimmedString(body.company_website)) {
    sendJson(res, 200, {
      ok: true,
      stored: false,
      emailed: false,
      message: '문의가 접수되었습니다.',
    });
    return;
  }

  const input = {
    name: asTrimmedString(body.name),
    contact: asTrimmedString(body.contact),
    email: asTrimmedString(body.email),
    topic: asTrimmedString(body.topic),
    message: asTrimmedString(body.message),
    agree: body.agree === true || body.agree === 'true' || body.agree === 'on' || body.agree === 1,
  };

  const errors = validate(input);
  if (errors.length > 0) {
    sendJson(res, 400, {
      ok: false,
      stored: false,
      emailed: false,
      message: errors.join(' '),
    });
    return;
  }

  let stored = false;
  try {
    stored = await storeInquiry(input);
  } catch (err) {
    console.error('inquiry: db store failed:', safeErrorLabel(err));
    stored = false;
  }

  let emailed = false;
  try {
    emailed = await sendMail(input);
  } catch (err) {
    console.error('inquiry: mail send failed:', safeErrorLabel(err));
    emailed = false;
  }

  if (stored || emailed) {
    sendJson(res, 200, {
      ok: true,
      stored,
      emailed,
      message: '문의가 접수되었습니다. 확인 후 연락드리겠습니다.',
    });
    return;
  }

  sendJson(res, 502, {
    ok: false,
    stored,
    emailed,
    message: `문의 전송에 실패했습니다. ${RECIPIENT} 로 직접 메일을 보내 주시거나 잠시 후 다시 시도해 주세요.`,
  });
};
