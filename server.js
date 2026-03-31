const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const crypto  = require('crypto');
const app     = express();

app.use(express.json());

// ── DB 초기화 ─────────────────────────────────────────────
const db = new sqlite3.Database('license.db');

db.serialize(() => {
    // 라이선스 코드 테이블
    db.run(`
        CREATE TABLE IF NOT EXISTS licenses (
            code        TEXT PRIMARY KEY,
            type        TEXT NOT NULL DEFAULT 'normal',  -- normal / admin
            created_at  TEXT NOT NULL,
            expires_at  TEXT,                            -- NULL = 무제한
            memo        TEXT
        )
    `);

    // 접속 세션 테이블
    db.run(`
        CREATE TABLE IF NOT EXISTS sessions (
            code        TEXT NOT NULL,
            pc_id       TEXT NOT NULL,
            last_beat   INTEGER NOT NULL,               -- 마지막 하트비트 시간
            PRIMARY KEY (code, pc_id)
        )
    `);

    // 기본 관리자 코드 생성 (없으면)
    db.get("SELECT code FROM licenses WHERE type='admin' LIMIT 1", (err, row) => {
        if (!row) {
            const adminCode = 'ADMIN-' + crypto.randomBytes(4).toString('hex').toUpperCase();
            db.run(`INSERT INTO licenses (code, type, created_at) VALUES (?, 'admin', datetime('now'))`, [adminCode]);
            console.log(`[초기화] 관리자 코드 생성: ${adminCode}`);
        }
    });
});

// ── 하트비트 타임아웃 (30초) ──────────────────────────────
const HEARTBEAT_TIMEOUT = 30 * 1000;

// ── 만료된 세션 자동 정리 ─────────────────────────────────
setInterval(() => {
    const cutoff = Date.now() - HEARTBEAT_TIMEOUT;
    db.run(`DELETE FROM sessions WHERE last_beat < ?`, [cutoff]);
}, 10000);

// ─────────────────────────────────────────────────────────
// POST /connect
// 프로그램 시작 시 접속 요청
// body: { code, pc_id }
// ─────────────────────────────────────────────────────────
app.post('/connect', (req, res) => {
    const { code, pc_id } = req.body;

    if (!code || !pc_id)
        return res.json({ ok: false, msg: '코드와 PC ID가 필요합니다' });

    // 코드 존재 확인
    db.get(`SELECT * FROM licenses WHERE code = ?`, [code], (err, license) => {
        if (!license)
            return res.json({ ok: false, msg: '유효하지 않은 코드입니다' });

        // 만료일 확인
        if (license.expires_at && new Date(license.expires_at) < new Date())
            return res.json({ ok: false, msg: '만료된 코드입니다' });

        // 관리자 코드면 바로 허용
        if (license.type === 'admin') {
            upsertSession(code, pc_id);
            return res.json({ ok: true, type: 'admin', msg: '관리자 접속 허용' });
        }

        // 일반 코드 - 다른 PC에서 접속 중인지 확인
        const cutoff = Date.now() - HEARTBEAT_TIMEOUT;
        db.get(
            `SELECT * FROM sessions WHERE code = ? AND pc_id != ? AND last_beat > ?`,
            [code, pc_id, cutoff],
            (err, session) => {
                if (session)
                    return res.json({ ok: false, msg: '다른 PC에서 이미 접속 중인 코드입니다' });

                upsertSession(code, pc_id);
                res.json({ ok: true, type: 'normal', msg: '접속 허용' });
            }
        );
    });
});

// ─────────────────────────────────────────────────────────
// POST /heartbeat
// 프로그램 실행 중 주기적으로 호출 (20초마다)
// body: { code, pc_id }
// ─────────────────────────────────────────────────────────
app.post('/heartbeat', (req, res) => {
    const { code, pc_id } = req.body;

    db.run(
        `UPDATE sessions SET last_beat = ? WHERE code = ? AND pc_id = ?`,
        [Date.now(), code, pc_id],
        function (err) {
            if (this.changes === 0)
                return res.json({ ok: false, msg: '세션 없음' });
            res.json({ ok: true });
        }
    );
});

// ─────────────────────────────────────────────────────────
// POST /disconnect
// 프로그램 종료 시 호출
// body: { code, pc_id }
// ─────────────────────────────────────────────────────────
app.post('/disconnect', (req, res) => {
    const { code, pc_id } = req.body;
    db.run(`DELETE FROM sessions WHERE code = ? AND pc_id = ?`, [code, pc_id]);
    res.json({ ok: true });
});

// ─────────────────────────────────────────────────────────
// 관리자 API - 코드 생성
// POST /admin/create
// body: { admin_code, type, expires_at, memo }
// ─────────────────────────────────────────────────────────
app.post('/admin/create', (req, res) => {
    const { admin_code, type = 'normal', expires_at, memo } = req.body;

    // 관리자 코드 확인
    db.get(`SELECT * FROM licenses WHERE code = ? AND type = 'admin'`, [admin_code], (err, row) => {
        if (!row)
            return res.json({ ok: false, msg: '관리자 권한 없음' });

        // 새 코드 생성
        const newCode = generateCode();
        db.run(
            `INSERT INTO licenses (code, type, created_at, expires_at, memo) VALUES (?, ?, datetime('now'), ?, ?)`,
            [newCode, type, expires_at || null, memo || null],
            (err) => {
                if (err) return res.json({ ok: false, msg: '코드 생성 실패' });
                res.json({ ok: true, code: newCode });
            }
        );
    });
});

// ─────────────────────────────────────────────────────────
// 관리자 API - 코드 목록
// GET /admin/list?admin_code=ADMIN-XXXX
// ─────────────────────────────────────────────────────────
app.get('/admin/list', (req, res) => {
    const { admin_code } = req.query;

    db.get(`SELECT * FROM licenses WHERE code = ? AND type = 'admin'`, [admin_code], (err, row) => {
        if (!row)
            return res.json({ ok: false, msg: '관리자 권한 없음' });

        db.all(`SELECT * FROM licenses ORDER BY created_at DESC`, (err, licenses) => {
            db.all(`SELECT * FROM sessions`, (err, sessions) => {
                res.json({ ok: true, licenses, sessions });
            });
        });
    });
});

// ─────────────────────────────────────────────────────────
// 관리자 API - 코드 삭제
// POST /admin/delete
// body: { admin_code, target_code }
// ─────────────────────────────────────────────────────────
app.post('/admin/delete', (req, res) => {
    const { admin_code, target_code } = req.body;

    db.get(`SELECT * FROM licenses WHERE code = ? AND type = 'admin'`, [admin_code], (err, row) => {
        if (!row)
            return res.json({ ok: false, msg: '관리자 권한 없음' });

        db.run(`DELETE FROM licenses WHERE code = ?`, [target_code]);
        db.run(`DELETE FROM sessions WHERE code = ?`, [target_code]);
        res.json({ ok: true });
    });
});

// ── 유틸 ──────────────────────────────────────────────────
function generateCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 16; i++) {
        if (i > 0 && i % 4 === 0) code += '-';
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;  // 예: ABCD-EFGH-IJKL-MNOP
}

function upsertSession(code, pc_id) {
    db.run(
        `INSERT OR REPLACE INTO sessions (code, pc_id, last_beat) VALUES (?, ?, ?)`,
        [code, pc_id, Date.now()]
    );
}

// ── 서버 시작 ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`[서버] 포트 ${PORT}에서 실행 중`);
});
