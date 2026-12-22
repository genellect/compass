import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext, type Context } from "node:vm";
import { describe, expect, it } from "vitest";
import { FOCUS_AREA_OPTIONS, INTEREST_OPTIONS } from "../src/lib/community-registration-schema";

const gasSource = readFileSync(new URL("../google-apps-script/Code.gs", import.meta.url), "utf8");
const sharedSecret = "a-secure-shared-secret-with-more-than-32-characters";
const adminRecipient = "community-operator@example.invalid";
const requestId = "1f386090-84e0-4c2f-a4d7-6f8f4f8ad141";
const payload = {
  sharedSecret,
  requestId,
  receivedAt: "2026-07-29T01:23:45.000Z",
  name: "松井 優人",
  email: "sample@st.kitasato-u.ac.jp",
  facultyDepartment: "薬学部 薬学科",
  studentId: "PP00000",
  year: "1年",
  focusAreas: [FOCUS_AREA_OPTIONS[0], FOCUS_AREA_OPTIONS[1]],
  interests: [INTEREST_OPTIONS[0], INTEREST_OPTIONS[1]],
  motivation: "英語学習イベントを企画してみたいです。"
};

type SentEmail = {
  body: string;
  options: { name: string; replyTo: string };
  subject: string;
  to: string;
};

type GasResponse = {
  content: string;
  mimeType?: string;
  setMimeType: (mimeType: string) => GasResponse;
};

type GasContext = Context & {
  doPost: (event: { postData: { contents: string; type: string } }) => GasResponse;
};

function createGasRuntime(options: {
  adminEmail?: string;
  failSends?: number;
  now?: () => number;
  quota?: number;
  secret?: string;
} = {}) {
  const properties = new Map<string, string>();
  if (options.secret !== "missing") {
    properties.set("FORM_SHARED_SECRET", options.secret ?? sharedSecret);
  }
  if (options.adminEmail !== "missing") {
    properties.set(
      "COMMUNITY_ADMIN_RECIPIENT_EMAIL",
      options.adminEmail ?? adminRecipient
    );
  }
  const sentEmails: SentEmail[] = [];
  const scriptProperties = {
    getProperty(key: string) {
      return properties.get(key) ?? null;
    },
    getProperties() {
      return Object.fromEntries(properties);
    },
    deleteProperty(key: string) {
      properties.delete(key);
      return scriptProperties;
    },
    setProperty(key: string, value: string) {
      properties.set(key, value);
      return scriptProperties;
    }
  };

  let remainingFailures = options.failSends ?? 0;
  const context = createContext({
    console: { error: () => undefined },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput(content: string): GasResponse {
        return {
          content,
          setMimeType(mimeType: string) {
            this.mimeType = mimeType;
            return this;
          }
        };
      }
    },
    LockService: {
      getScriptLock: () => ({
        releaseLock: () => undefined,
        tryLock: () => true
      })
    },
    MailApp: {
      getRemainingDailyQuota: () => options.quota ?? 1000,
      sendEmail(to: string, subject: string, body: string, emailOptions: SentEmail["options"]) {
        if (remainingFailures > 0) {
          remainingFailures -= 1;
          throw new Error("synthetic mail failure");
        }
        sentEmails.push({ to, subject, body, options: emailOptions });
      }
    },
    PropertiesService: {
      getScriptProperties: () => scriptProperties
    },
    Utilities: {
      Charset: { UTF_8: "UTF-8" },
      computeHmacSha256Signature: (value: string, secret: string) =>
        Array.from(new Int8Array(createHmac("sha256", secret).update(value).digest())),
      formatDate: () => "2026-07-29 10:23:45",
      newBlob: (content: string) => ({ getBytes: () => Array.from(new TextEncoder().encode(content)) })
    }
  }) as GasContext;

  runInContext(gasSource, context);
  if (options.now) {
    context.testNow = options.now;
    runInContext("Date.now = () => testNow();", context);
  }
  return { context, properties, sentEmails };
}

function post(context: GasContext, body: unknown) {
  const response = context.doPost({
    postData: {
      contents: JSON.stringify(body),
      type: "application/json"
    }
  });
  return JSON.parse(response.content) as { code?: string; duplicate?: boolean; ok: boolean; requestId?: string };
}

describe("Community registration Google Apps Script", () => {
  it("sends the operator and applicant emails with the required content", () => {
    const runtime = createGasRuntime();
    const result = post(runtime.context, payload);

    expect(result).toEqual({ ok: true, requestId });
    expect(runtime.sentEmails).toHaveLength(2);

    const operator = runtime.sentEmails[0];
    expect(operator.to).toBe(adminRecipient);
    expect(operator.subject).toBe("【COMPASS】Community登録申請");
    expect(operator.options).toEqual({
      name: "COMPASS",
      replyTo: payload.email
    });
    expect(operator.body).toContain("COMPASS Communityの登録申請がありました。");
    expect(operator.body).toContain("・氏名：松井 優人");
    expect(operator.body).toContain("・学籍番号：PP00000");
    expect(operator.body).toContain("・興味のあること・頑張りたいこと：");
    expect(operator.body).toContain(`・${FOCUS_AREA_OPTIONS[1]}`);
    expect(operator.body).toContain(`・${INTEREST_OPTIONS[1]}`);
    expect(operator.body).toContain("※本メールはGoogle Apps Scriptにより自動送信されています。");

    const applicant = runtime.sentEmails[1];
    expect(applicant.to).toBe(payload.email);
    expect(applicant.subject).toBe("【COMPASS】コミュニティ参加フォームを受け付けました");
    expect(applicant.options).toEqual({
      name: "COMPASS",
      replyTo: adminRecipient
    });
    expect(applicant.body).toBe(`松井 優人 さん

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
――――――――――――――――`);
  });

  it("does not resend either email for an already completed request", () => {
    const runtime = createGasRuntime();
    expect(post(runtime.context, payload).ok).toBe(true);
    const duplicate = post(runtime.context, payload);

    expect(duplicate).toEqual({ ok: true, requestId, duplicate: true });
    expect(runtime.sentEmails).toHaveLength(2);
  });

  it("accepts the previous relay shape during the GAS-first deployment window", () => {
    const runtime = createGasRuntime();
    const legacyPayload = { ...payload } as Partial<typeof payload>;
    delete legacyPayload.focusAreas;
    const result = post(runtime.context, {
      ...legacyPayload,
      requestId: "2f386090-84e0-4c2f-a4d7-6f8f4f8ad142"
    });

    expect(result.ok).toBe(true);
    expect(runtime.sentEmails[0]?.body).toContain("・（旧フォームからの送信）");
  });

  it("rejects an explicitly empty focus-area selection", () => {
    const runtime = createGasRuntime();
    expect(post(runtime.context, { ...payload, focusAreas: [] })).toEqual({
      ok: false,
      code: "validation"
    });
    expect(runtime.sentEmails).toHaveLength(0);
  });

  it("rejects an invalid shared secret and invalid student email", () => {
    const runtime = createGasRuntime();
    const unauthorized = post(runtime.context, { ...payload, sharedSecret: "wrong" });
    const invalidEmail = post(runtime.context, { ...payload, email: "student@example.com" });

    expect(unauthorized).toEqual({ ok: false, code: "unauthorized" });
    expect(invalidEmail).toEqual({ ok: false, code: "validation" });
    expect(runtime.sentEmails).toHaveLength(0);
  });

  it("fails closed when the operator recipient is missing or malformed", () => {
    for (const adminEmail of [
      "missing",
      "invalid-address",
      "operator@example.invalid\nBcc:x@example.invalid",
      "first@example.invalid,second@example.invalid"
    ]) {
      const runtime = createGasRuntime({ adminEmail });
      expect(post(runtime.context, payload)).toEqual({
        ok: false,
        code: "configuration"
      });
      expect(runtime.sentEmails).toHaveLength(0);
    }
  });

  it("stops before sending when the Apps Script daily quota is insufficient", () => {
    const runtime = createGasRuntime({ quota: 1 });
    const result = post(runtime.context, payload);

    expect(result).toEqual({ ok: false, code: "quota" });
    expect(runtime.sentEmails).toHaveLength(0);
  });

  it("limits new applications per address without storing the address or blocking retries", () => {
    const runtime = createGasRuntime();
    const id = (n: number) => `1f386090-84e0-4c2f-a4d7-6f8f4f8ad14${n}`;
    for (const n of [1, 2, 3]) expect(post(runtime.context, { ...payload, requestId: id(n) }).ok).toBe(true);
    expect(post(runtime.context, { ...payload, requestId: id(4) })).toEqual({ ok: false, code: "rate_limited" });
    expect(post(runtime.context, { ...payload, requestId: id(3) })).toMatchObject({ ok: true, duplicate: true });
    expect(post(runtime.context, { ...payload, requestId: id(5), email: "other@st.kitasato-u.ac.jp" }).ok).toBe(true);
    expect(runtime.sentEmails).toHaveLength(8);
    expect(JSON.stringify([...runtime.properties])).not.toContain(payload.email);
  });

  it("accepts new applications again after the 24-hour window and clears expired records", () => {
    let now = Date.parse("2026-07-29T00:00:00.000Z");
    const runtime = createGasRuntime({ now: () => now });
    const id = (n: number) => `1f386090-84e0-4c2f-a4d7-6f8f4f8ad14${n}`;
    for (const n of [1, 2, 3]) expect(post(runtime.context, { ...payload, requestId: id(n) }).ok).toBe(true);
    expect(post(runtime.context, { ...payload, requestId: id(4) }).code).toBe("rate_limited");

    now += 24 * 60 * 60 * 1000;
    expect(post(runtime.context, { ...payload, requestId: id(5), email: "other@st.kitasato-u.ac.jp" }).ok).toBe(true);
    expect([...runtime.properties.keys()].filter((key) => key.startsWith("COMMUNITY_RATE_EMAIL_"))).toHaveLength(1);
    expect(post(runtime.context, { ...payload, requestId: id(4) }).ok).toBe(true);
  });

  it("does not count applications whose mail was never sent", () => {
    const runtime = createGasRuntime({ failSends: 5 });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(post(runtime.context, payload)).toEqual({ ok: false, code: "email" });
    }
    expect(post(runtime.context, payload).ok).toBe(true);
  });

  it("rejects control characters in the name", () => {
    const runtime = createGasRuntime();
    expect(post(runtime.context, { ...payload, name: "山田\n太郎" })).toEqual({ ok: false, code: "validation" });
    expect(runtime.sentEmails).toHaveLength(0);
  });
});
