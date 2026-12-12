'use strict';

/**
 * 제너리 홈페이지 상태 확인 API (Vercel Node 서버리스 함수)
 *
 * GET /api/health
 * 응답: { ok: true, db: boolean, mail: 'resend' | 'smtp' | 'formsubmit', time: ISO 문자열 }
 *
 * 환경변수의 "설정 여부"만 알려주며, 값 자체는 절대 노출하지 않는다.
 */

function mailMode() {
  if (process.env.RESEND_API_KEY) return 'resend';
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return 'smtp';
  }
  return 'formsubmit';
}

module.exports = (req, res) => {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(
    JSON.stringify({
      ok: true,
      db: Boolean(process.env.DATABASE_URL),
      mail: mailMode(),
      time: new Date().toISOString(),
    })
  );
};
