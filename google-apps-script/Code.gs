const CONFIG = Object.freeze({
  ADMIN_EMAIL_PROPERTY: "COMMUNITY_ADMIN_RECIPIENT_EMAIL",
  FORM_SECRET_PROPERTY: "FORM_SHARED_SECRET",
  IDEMPOTENCY_PROPERTY: "COMMUNITY_REGISTRATION_IDEMPOTENCY",
  EMAIL_RATE_PREFIX: "COMMUNITY_RATE_EMAIL_",
  EMAIL_RATE_WINDOW_MS: 24 * 60 * 60 * 1000,
  EMAIL_RATE_LIMIT: 3,
  MAX_BODY_BYTES: 16 * 1024,
  MAX_TRACKED_REQUESTS: 50,
  SENDER_NAME: "COMPASS",
  TIME_ZONE: "Asia/Tokyo",
  YEARS: Object.freeze(["1年", "2年", "3年", "4年", "5・6年", "大学院生"]),
  FOCUS_AREAS: Object.freeze([
    "AI活用",
    "英語学習",
    "生命科学",
    "IT・プログラミング",
    "起業・ビジネス",
    "留学・海外進学"
  ]),
  INTERESTS: Object.freeze([
    "イベント企画",
    "SNS発信",
    "写真撮影",
    "Webサイト制作",
    "動画制作",
    "デザイン・資料制作",
    "本格的なシステム開発",
    "まずは話を聞いてみたい"
  ])
});

function doGet() {
  return jsonResponse_({ ok: false, code: "method_not_allowed" });
}

function doPost(event) {
  if (
    !event ||
    !event.postData ||
    typeof event.postData.type !== "string" ||
    !event.postData.type.toLowerCase().startsWith("application/json")
  ) {
    return jsonResponse_({ ok: false, code: "content_type" });
  }

  const contents = event.postData.contents || "";
  if (Utilities.newBlob(contents).getBytes().length > CONFIG.MAX_BODY_BYTES) {
    return jsonResponse_({ ok: false, code: "body_too_large" });
  }

  let raw;
  try {
    raw = JSON.parse(contents);
  } catch (_error) {
    return jsonResponse_({ ok: false, code: "invalid_json" });
  }

  const scriptProperties = PropertiesService.getScriptProperties();
  const expectedSecret = scriptProperties.getProperty(CONFIG.FORM_SECRET_PROPERTY);
  const adminEmail = readConfiguredEmail_(
    scriptProperties,
    CONFIG.ADMIN_EMAIL_PROPERTY
  );
  if (!expectedSecret || expectedSecret.length < 32 || !adminEmail) {
    console.error("Community registration server configuration is incomplete.");
    return jsonResponse_({ ok: false, code: "configuration" });
  }

  if (!constantTimeEquals_(expectedSecret, raw && raw.sharedSecret)) {
    return jsonResponse_({ ok: false, code: "unauthorized" });
  }

  const validated = validateRegistration_(raw);
  if (!validated.ok) {
    return jsonResponse_({ ok: false, code: "validation" });
  }

  const payload = validated.data;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return jsonResponse_({ ok: false, code: "busy" });
  }

  try {
    const ledger = readLedger_(scriptProperties);
    const state = ledger[payload.requestId] || {
      applicantSent: false,
      operatorSent: false,
      updatedAt: ""
    };

    const pendingRecipients = Number(!state.operatorSent) + Number(!state.applicantSent);
    if (pendingRecipients === 0) {
      return jsonResponse_({ ok: true, requestId: payload.requestId, duplicate: true });
    }

    // A retry of a partly delivered request is already in the ledger and must
    // always be allowed to finish, so only new applications are limited.
    const now = Date.now();
    const emailRateKey = emailRateKey_(expectedSecret, payload.email);
    const recentApplications = readEmailRate_(scriptProperties, emailRateKey, now);
    if (!ledger[payload.requestId] && recentApplications.length >= CONFIG.EMAIL_RATE_LIMIT) {
      return jsonResponse_({ ok: false, code: "rate_limited" });
    }

    if (MailApp.getRemainingDailyQuota() < pendingRecipients) {
      console.error(`Community registration mail quota is insufficient. requestId=${payload.requestId}`);
      return jsonResponse_({ ok: false, code: "quota" });
    }

    if (!state.operatorSent) {
      MailApp.sendEmail(
        adminEmail,
        "【COMPASS】Community登録申請",
        buildOperatorText_(payload),
        {
          name: CONFIG.SENDER_NAME,
          replyTo: payload.email
        }
      );
      state.operatorSent = true;
      state.updatedAt = new Date().toISOString();
      saveLedgerState_(scriptProperties, ledger, payload.requestId, state);
      // Count an application only once mail was sent, so failures never lock
      // an applicant out.
      scriptProperties.setProperty(emailRateKey, JSON.stringify(recentApplications.concat(now)));
    }

    if (!state.applicantSent) {
      MailApp.sendEmail(
        payload.email,
        "【COMPASS】コミュニティ参加フォームを受け付けました",
        buildApplicantText_(payload),
        {
          name: CONFIG.SENDER_NAME,
          replyTo: adminEmail
        }
      );
      state.applicantSent = true;
      state.updatedAt = new Date().toISOString();
      saveLedgerState_(scriptProperties, ledger, payload.requestId, state);
    }

    return jsonResponse_({ ok: true, requestId: payload.requestId });
  } catch (_error) {
    console.error(`Community registration email delivery failed. requestId=${payload.requestId}`);
    return jsonResponse_({ ok: false, code: "email" });
  } finally {
    lock.releaseLock();
  }
}

function readConfiguredEmail_(scriptProperties, propertyName) {
  const raw = scriptProperties.getProperty(propertyName);
  if (typeof raw !== "string") return "";

  const email = raw.trim().toLowerCase();
  if (
    email.length < 3 ||
    email.length > 254 ||
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(email)
  ) {
    return "";
  }
  return email;
}

function validateRegistration_(raw) {
  if (!raw || Object.prototype.toString.call(raw) !== "[object Object]") {
    return { ok: false };
  }

  const allowedKeys = [
    "sharedSecret",
    "requestId",
    "receivedAt",
    "name",
    "email",
    "facultyDepartment",
    "studentId",
    "year",
    "focusAreas",
    "interests",
    "motivation"
  ];
  if (Object.keys(raw).some((key) => allowedKeys.indexOf(key) === -1)) {
    return { ok: false };
  }

  if (
    typeof raw.name !== "string" ||
    typeof raw.email !== "string" ||
    typeof raw.facultyDepartment !== "string" ||
    typeof raw.studentId !== "string" ||
    typeof raw.year !== "string" ||
    (raw.focusAreas !== undefined && !Array.isArray(raw.focusAreas)) ||
    !Array.isArray(raw.interests) ||
    typeof raw.motivation !== "string" ||
    typeof raw.requestId !== "string" ||
    typeof raw.receivedAt !== "string"
  ) {
    return { ok: false };
  }

  const name = raw.name.trim();
  const email = raw.email.trim().toLowerCase();
  const facultyDepartment = raw.facultyDepartment.trim();
  const studentId = raw.studentId.trim().toUpperCase();
  const year = raw.year.trim();
  const motivation = raw.motivation.trim();
  // Keep the relay compatible while GAS is deployed immediately before the
  // Pages release. The public Pages Function requires this field after cutover.
  const focusAreas = Array.isArray(raw.focusAreas)
    ? raw.focusAreas.map((item) => typeof item === "string" ? item.trim() : "")
    : [];
  const interests = raw.interests.map((item) => typeof item === "string" ? item.trim() : "");

  if (name.length < 2 || name.length > 20 || /[\u0000-\u001F\u007F]/.test(name)) return { ok: false };
  if (email.length > 254 || !/^[^\s@]+@st\.kitasato-u\.ac\.jp$/.test(email)) return { ok: false };
  if (facultyDepartment.length < 5 || facultyDepartment.length > 30) return { ok: false };
  if (!/^[A-Z]{2}\d{5,6}$/.test(studentId)) return { ok: false };
  if (CONFIG.YEARS.indexOf(year) === -1) return { ok: false };
  if (raw.focusAreas !== undefined && (focusAreas.length < 1 || focusAreas.length > CONFIG.FOCUS_AREAS.length)) return { ok: false };
  if (focusAreas.length > 0 && focusAreas.some((item) => CONFIG.FOCUS_AREAS.indexOf(item) === -1)) return { ok: false };
  if (focusAreas.length > 0 && new Set(focusAreas).size !== focusAreas.length) return { ok: false };
  if (interests.length < 1 || interests.length > CONFIG.INTERESTS.length) return { ok: false };
  if (interests.some((item) => CONFIG.INTERESTS.indexOf(item) === -1)) return { ok: false };
  if (new Set(interests).size !== interests.length) return { ok: false };
  if (motivation.length > 1000) return { ok: false };
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.requestId)) {
    return { ok: false };
  }

  const receivedDate = new Date(raw.receivedAt);
  if (Number.isNaN(receivedDate.getTime())) return { ok: false };

  return {
    ok: true,
    data: {
      requestId: raw.requestId.toLowerCase(),
      receivedAt: receivedDate.toISOString(),
      name,
      email,
      facultyDepartment,
      studentId,
      year,
      focusAreas,
      interests,
      motivation
    }
  };
}

function buildOperatorText_(payload) {
  const focusAreas = payload.focusAreas.length > 0
    ? payload.focusAreas.map((focusArea) => `  ・${focusArea}`).join("\n")
    : "  ・（旧フォームからの送信）";
  const interests = payload.interests.map((interest) => `  ・${interest}`).join("\n");
  const motivation = payload.motivation || "（記入なし）";
  const receivedAt = Utilities.formatDate(
    new Date(payload.receivedAt),
    CONFIG.TIME_ZONE,
    "yyyy-MM-dd HH:mm:ss"
  );

  return `COMPASS Communityの登録申請がありました。

・氏名：${payload.name}
・学生メールアドレス：${payload.email}
・学部・学科：${payload.facultyDepartment}
・学籍番号：${payload.studentId}
・学年：${payload.year}
・興味のあること・頑張りたいこと：
${focusAreas}
・やってみたい活動：
${interests}
・興味を持った理由や、やってみたいこと：
${motivation}

・受付日時：${receivedAt}（日本時間）
・受付ID：${payload.requestId}

※本メールはGoogle Apps Scriptにより自動送信されています。`;
}

function buildApplicantText_(payload) {
  return `${payload.name} さん

COMPASSにご関心をお寄せいただき、ありがとうございます。

コミュニティ参加フォームへのご登録を受け付けました。
今後の活動等につきましては、内容を確認のうえ、代表よりご登録のメールアドレス宛にご連絡いたします。

今後ともCOMPASSをよろしくお願いいたします。

※本メールはGoogle Apps Scriptにより自動送信されています。

【本メールにお心当たりのない方へ】

メールアドレスが誤って入力された可能性がございます。大変お手数ですが、本メールへの返信、または公式サイトのお問い合わせフォームよりご連絡いただけますと幸いです。

――――――――――――――――
教育・テクノロジープラットフォーム COMPASS
代表　Yuto Matsui

公式サイト
https://compass-official.pages.dev/
――――――――――――――――`;
}

// The key holds an HMAC of the address, never the address itself.
function emailRateKey_(secret, email) {
  return CONFIG.EMAIL_RATE_PREFIX + hmacHex_(secret, `community-rate-v1:${email}`);
}

function readEmailRate_(scriptProperties, emailRateKey, now) {
  const cutoff = now - CONFIG.EMAIL_RATE_WINDOW_MS;
  const properties = scriptProperties.getProperties();
  Object.keys(properties).forEach((key) => {
    if (key.startsWith(CONFIG.EMAIL_RATE_PREFIX) && !readTimestamps_(properties[key], cutoff).length) {
      scriptProperties.deleteProperty(key);
    }
  });
  return readTimestamps_(properties[emailRateKey], cutoff);
}

function readTimestamps_(raw, cutoff) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter((value) => Number.isFinite(value) && value > cutoff) : [];
  } catch (_error) {
    return [];
  }
}

function hmacHex_(secret, value) {
  return Utilities
    .computeHmacSha256Signature(value, secret, Utilities.Charset.UTF_8)
    .map((byte) => (byte < 0 ? byte + 256 : byte).toString(16).padStart(2, "0"))
    .join("");
}

function readLedger_(scriptProperties) {
  const raw = scriptProperties.getProperty(CONFIG.IDEMPOTENCY_PROPERTY);
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    return parsed && Object.prototype.toString.call(parsed) === "[object Object]" ? parsed : {};
  } catch (_error) {
    return {};
  }
}

function saveLedgerState_(scriptProperties, ledger, requestId, state) {
  ledger[requestId] = state;

  const trimmedLedger = {};
  Object.keys(ledger)
    .sort((left, right) => String(ledger[right].updatedAt).localeCompare(String(ledger[left].updatedAt)))
    .slice(0, CONFIG.MAX_TRACKED_REQUESTS)
    .forEach((key) => {
      trimmedLedger[key] = ledger[key];
    });

  scriptProperties.setProperty(CONFIG.IDEMPOTENCY_PROPERTY, JSON.stringify(trimmedLedger));
}

function constantTimeEquals_(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  if (expected.length !== actual.length) return false;

  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ actual.charCodeAt(index);
  }
  return difference === 0;
}

function jsonResponse_(body) {
  return ContentService
    .createTextOutput(JSON.stringify(body))
    .setMimeType(ContentService.MimeType.JSON);
}
