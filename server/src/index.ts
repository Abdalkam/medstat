 // index.ts — Medstat API

import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "crypto";

// africastalking ships without TypeScript types; require() keeps it untyped.
const africastalking = require("africastalking");

dotenv.config();

// ==========================================
// CONFIG
// ==========================================

const app = express();

app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ limit: "5mb", extended: true }));

const PORT = Number(process.env.PORT) || 3001;

// Configure JWT_SECRET in Render with a strong random secret.
// Do not rely on the fallback in production.
const JWT_SECRET = process.env.JWT_SECRET || "super_secret_temp_key_change_me";

const DAILY_API_KEY = process.env.DAILY_API_KEY;

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseKey) {
    console.error("FATAL: Missing Supabase environment variables!");
    process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);

const at = africastalking({
    apiKey: process.env.AT_API_KEY || "",
    username: process.env.AT_USERNAME || "",
});

const smsService: any = at.SMS;

const SMS_SENDER_IDS = ["MEDSTAT", "ATTech"] as const;

const otpStore = new Map<string, { code: string; expires: number }>();

setInterval(() => {
    const now = Date.now();

    for (const [key, value] of otpStore) {
        if (value.expires < now) otpStore.delete(key);
    }
}, 10 * 60 * 1000).unref();

// ==========================================
// MTN MoMo PREPAID WALLET — CONFIG & HELPERS
// ==========================================

const MTN_TARGET_ENV =
    process.env.MTN_TARGET_ENV ||
    process.env.MTN_MOMO_TARGET_ENV ||
    "sandbox";

const MTN_IS_SANDBOX = MTN_TARGET_ENV === "sandbox";

const MTN_BASE_URL = (
    process.env.MTN_BASE_URL ||
    process.env.MTN_MOMO_BASE_URL ||
    (MTN_IS_SANDBOX
        ? "https://sandbox.momodeveloper.mtn.com"
        : "https://momoapi.momo.africa")
).replace(/\/+$/, "");

const MTN_TARGET_ENV_HEADER =
    MTN_TARGET_ENV === "sandbox"
        ? "sandbox"
        : MTN_TARGET_ENV === "production"
            ? "mtnuganda"
            : MTN_TARGET_ENV;

const MTN_SUBSCRIPTION_KEY =
    process.env.MTN_SUBSCRIPTION_KEY ||
    process.env.MTN_MOMO_SUBSCRIPTION_KEY ||
    "";

const MTN_API_USER =
    process.env.MTN_API_USER ||
    process.env.MTN_MOMO_USER_ID ||
    "";

const MTN_API_KEY =
    process.env.MTN_API_KEY ||
    process.env.MTN_MOMO_API_KEY ||
    "";

const MTN_CURRENCY = MTN_IS_SANDBOX ? "EUR" : "UGX";

const MIN_TOPUP_UGX = 1000;
const MAX_TOPUP_UGX = 10000000;

function momoConfigured(): boolean {
    return Boolean(
        MTN_SUBSCRIPTION_KEY &&
        MTN_API_USER &&
        MTN_API_KEY
    );
}

function momoMissingVars(): string[] {
    const missing: string[] = [];

    if (!MTN_SUBSCRIPTION_KEY) {
        missing.push("MTN_SUBSCRIPTION_KEY");
    }

    if (!MTN_API_USER) {
        missing.push("MTN_API_USER");
    }

    if (!MTN_API_KEY) {
        missing.push("MTN_API_KEY");
    }

    return missing;
}

if (momoConfigured()) {
    console.log(
        `MTN MoMo wallet ready (environment: ${MTN_TARGET_ENV}, currency: ${MTN_CURRENCY})`
    );
} else {
    console.warn(
        `MTN MoMo wallet DISABLED - missing environment variables: ${momoMissingVars().join(", ")}. ` +
        "Set them in Render > Environment > Environment Variables (MTN_MOMO_* aliases are also accepted), then redeploy. " +
        "Wallet top-ups will fail until then."
    );
}

let momoTokenCache: {
    value: string;
    expiresAt: number;
} | null = null;

async function getMomoToken(): Promise<string> {
    if (
        momoTokenCache &&
        momoTokenCache.expiresAt > Date.now() + 30000
    ) {
        return momoTokenCache.value;
    }

    const basic = Buffer
        .from(`${MTN_API_USER}:${MTN_API_KEY}`)
        .toString("base64");

    const res = await fetch(
        `${MTN_BASE_URL}/collection/token${MTN_IS_SANDBOX ? "/" : ""}`,
        {
            method: "POST",
            headers: {
                Authorization: `Basic ${basic}`,
                "X-Reference-Id": MTN_API_USER,
                "X-Target-Environment": MTN_TARGET_ENV_HEADER,
                "Ocp-Apim-Subscription-Key": MTN_SUBSCRIPTION_KEY,
            },
        }
    );

    if (!res.ok) {
        throw new Error(
            `MTN token request failed (${res.status}): ${(await res.text()).slice(0, 200)}`
        );
    }

    const data: any = await res.json();

    momoTokenCache = {
        value: data.access_token,
        expiresAt:
            Date.now() +
            (Number(data.expires_in) || 3600) * 1000,
    };

    return momoTokenCache.value;
}

function normalizeMsisdn(raw: string): string {
    let digits = (raw || "").replace(/\D/g, "");

    if (digits.startsWith("0")) {
        digits = "256" + digits.slice(1);
    }

    if (!digits.startsWith("256") && digits.length === 9) {
        digits = "256" + digits;
    }

    return digits;
}

// ==========================================
// SHARED HELPERS
// ==========================================

function formatPhoneNumber(phone: string): string {
    if (!phone) return "";

    let cleanPhone = phone.replace(/[\s()-]/g, "");

    if (cleanPhone.startsWith("0")) {
        cleanPhone = "+256" + cleanPhone.substring(1);
    } else if (cleanPhone.startsWith("256")) {
        cleanPhone = "+" + cleanPhone;
    } else if (!cleanPhone.startsWith("+")) {
        cleanPhone = "+" + cleanPhone;
    }

    return cleanPhone;
}

async function sendSmsWithFallback(
    to: string[],
    message: string
): Promise<Array<{ phone: string; status: string }>> {
    const logs: Array<{ phone: string; status: string }> = [];
    let pending = [...to];

    for (const sender of SMS_SENDER_IDS) {
        if (pending.length === 0) break;

        const isLastSender =
            sender === SMS_SENDER_IDS[SMS_SENDER_IDS.length - 1];

        try {
            const result = await smsService.send({
                to: pending,
                message,
                from: sender,
            });

            const recipients: any[] =
                result?.SMSMessageData?.Recipients || [];

            const delivered = new Set<string>();

            for (const r of recipients) {
                if (r.status === "Success") {
                    logs.push({
                        phone: r.number,
                        status: "Success",
                    });

                    delivered.add(r.number);
                } else if (isLastSender) {
                    logs.push({
                        phone: r.number,
                        status: r.status || "Failed",
                    });
                }
            }

            pending = pending.filter(
                (n) => !delivered.has(n)
            );
        } catch (err: any) {
            console.error(
                `SMS send via "${sender}" failed:`,
                err?.message || err
            );
        }
    }

    for (const n of pending) {
        logs.push({
            phone: n,
            status: "Failed",
        });
    }

    return logs;
}

async function getActiveUnitPrice(
    tenantId: string,
    serviceCode: string
): Promise<number> {
    try {
        const today = new Date().toISOString().slice(0, 10);

        const { data: svc } = await supabase
            .from("billing_services")
            .select("id")
            .eq("tenant_id", tenantId)
            .eq("code", serviceCode)
            .eq("is_active", true)
            .maybeSingle();

        if (!svc) return 0;

        const { data: rate } = await supabase
            .from("billing_rates")
            .select("rate_ugx")
            .eq("service_id", svc.id)
            .eq("is_active", true)
            .lte("valid_from", today)
            .or(`valid_to.is.null,valid_to.gte.${today}`)
            .order("valid_from", { ascending: false })
            .limit(1)
            .maybeSingle();

        return rate?.rate_ugx ?? 0;
    } catch (e: any) {
        console.error(
            "Wallet pricing lookup failed (continuing unpriced):",
            e?.message
        );

        return 0;
    }
}

async function chargeWalletUsage(
    tenantId: string,
    serviceCode: string,
    quantity: number,
    description?: string
): Promise<{ ok: boolean; error?: string }> {
    try {
        const { error } = await supabase.rpc(
            "fn_record_usage",
            {
                p_tenant_id: tenantId,
                p_service_code: serviceCode,
                p_quantity: quantity,
                p_description: description ?? null,
                p_reference: null,
            }
        );

        if (error) {
            return {
                ok: false,
                error: error.message,
            };
        }

        return { ok: true };
    } catch (e: any) {
        return {
            ok: false,
            error: e?.message || "Wallet charge failed",
        };
    }
}

async function ensureWallet(
    tenantId: string
): Promise<{ id: string; balance: number } | null> {
    try {
        const { error: rpcError } = await supabase.rpc(
            "fn_ensure_wallet",
            { p_tenant_id: tenantId }
        );

        if (rpcError) {
            console.warn(
                "fn_ensure_wallet unavailable; checking wallets table:",
                rpcError.message
            );
        }
    } catch (error: any) {
        console.warn(
            "fn_ensure_wallet call failed; checking wallets table:",
            error?.message || error
        );
    }

    const { data: wallet, error } = await supabase
        .from("wallets")
        .select("id, balance, balance_ugx")
        .eq("tenant_id", tenantId)
        .maybeSingle();

    if (error) {
        console.error(
            "Could not read tenant wallet:",
            error.message
        );

        return null;
    }

    if (!wallet?.id) return null;

    const balance = Number(
        wallet.balance_ugx ?? wallet.balance ?? 0
    );

    return {
        id: wallet.id,
        balance: Number.isFinite(balance) ? balance : 0,
    };
}

// ==========================================
// MIDDLEWARE
// ==========================================

function requireAuth(
    req: Request,
    res: Response,
    next: NextFunction
) {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
        return res.status(401).json({
            error: "No token provided",
        });
    }

    try {
        const token = authHeader.replace("Bearer ", "");
        const decoded: any = jwt.verify(token, JWT_SECRET);

        req.body = req.body ?? {};
        req.body._auth = decoded;

        next();
    } catch (err) {
        return res.status(401).json({
            error: "Invalid or expired token.",
        });
    }
}

function resolveTenantScope(
    _auth: any,
    requestedTenantId?: unknown
): string {
    const requested =
        typeof requestedTenantId === "string" &&
        requestedTenantId
            ? requestedTenantId
            : null;

    return _auth.role === "admin" && requested
        ? requested
        : _auth.tenantId;
}

app.get("/api/health", (req: Request, res: Response) => {
    res.status(200).json({
        status: "ok",
        message: "MedStat API is running",
    });
});

// ==========================================
// DAILY ROOM
// ==========================================

app.post(
    "/api/create-daily-room",
    async (req: Request, res: Response) => {
        const { courseId } = req.body;

        if (!courseId) {
            return res.status(400).json({
                error: "Course ID is required",
            });
        }

        const roomName = `course-${courseId}`;

        try {
            const checkResponse = await fetch(
                `https://api.daily.co/v1/rooms/${roomName}`,
                {
                    method: "GET",
                    headers: {
                        Authorization: `Bearer ${DAILY_API_KEY}`,
                        "Content-Type": "application/json",
                    },
                }
            );

            if (checkResponse.ok) {
                const existingRoom: any =
                    await checkResponse.json();

                return res.status(200).json({
                    url: existingRoom.url,
                });
            }

            const createResponse = await fetch(
                "https://api.daily.co/v1/rooms",
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${DAILY_API_KEY}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        name: roomName,
                        properties: {
                            enable_screenshare: true,
                            enable_chat: true,
                            autojoin: true,
                            exp:
                                Math.floor(Date.now() / 1000) +
                                60 * 60 * 2,
                        },
                    }),
                }
            );

            const newRoom: any =
                await createResponse.json();

            if (!createResponse.ok) {
                throw new Error(
                    newRoom?.info || "Failed to create room"
                );
            }

            res.status(200).json({
                url: newRoom.url,
            });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// AUTH — SEND CODE (OTP)
// ==========================================

app.post(
    "/api/auth/send-code",
    async (req: Request, res: Response) => {
        const { phone: rawPhone } = req.body;

        if (!rawPhone) {
            return res.status(400).json({
                error: "Phone is required",
            });
        }

        const phone = formatPhoneNumber(rawPhone);

        const code = Math.floor(
            100000 + Math.random() * 900000
        ).toString();

        otpStore.set(phone, {
            code,
            expires: Date.now() + 5 * 60 * 1000,
        });

        const message =
            `Your SmartPages verification code is ${code}`;

        try {
            const finalLogs = await sendSmsWithFallback(
                [phone],
                message
            );

            const successEntry = finalLogs.find(
                (log) => log.status === "Success"
            );

            if (successEntry) {
                return res.json({ sent: true });
            }

            const atError =
                finalLogs[0]?.status ||
                "Failed to send verification SMS.";

            return res.status(500).json({
                error: atError,
            });
        } catch (error: any) {
            console.error(
                "Verification SMS Error:",
                error
            );

            if (
                error?.message &&
                error.message.includes("Unsupported")
            ) {
                return res.status(400).json({
                    error:
                        "Unsupported phone number format. Please use international format (e.g., +256...).",
                });
            }

            res.status(500).json({
                error:
                    error.message ||
                    "Failed to send SMS.",
            });
        }
    }
);

// ==========================================
// AUTH — VERIFY CODE
// ==========================================

app.post(
    "/api/auth/verify-code",
    async (req: Request, res: Response) => {
        const { phone: rawPhone, code } = req.body;

        if (!rawPhone || !code) {
            return res.status(400).json({
                error: "Missing fields",
            });
        }

        const phone = formatPhoneNumber(rawPhone);
        const storedOtp = otpStore.get(phone);

        if (!storedOtp) {
            return res.status(400).json({
                error:
                    "No code requested or number format mismatch.",
            });
        }

        if (Date.now() > storedOtp.expires) {
            otpStore.delete(phone);

            return res.status(400).json({
                error: "Code expired.",
            });
        }

        if (storedOtp.code !== code) {
            return res.status(400).json({
                error: "Invalid code",
            });
        }

        otpStore.delete(phone);

        try {
            const { data: tenant } = await supabase
                .from("tenants")
                .select("id")
                .eq("phone", phone)
                .single();

            const tempToken = jwt.sign(
                {
                    phone,
                    purpose: "otp-verified",
                },
                JWT_SECRET,
                { expiresIn: "5m" }
            );

            res.json({
                tenantExists: !!tenant,
                tempToken,
            });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// AUTH — LOOKUP TENANT
// ==========================================

app.post(
    "/api/auth/lookup-tenant",
    async (req: Request, res: Response) => {
        const { phone, business_name } = req.body;

        try {
            let query = supabase
                .from("tenants")
                .select("id, business_name, phone");

            if (phone) {
                const cleanPhone =
                    formatPhoneNumber(phone);

                query = query.eq("phone", cleanPhone);
            } else if (business_name) {
                query = query.ilike(
                    "business_name",
                    `%${business_name}%`
                );
            } else {
                return res.status(400).json({
                    error:
                        "Phone or business name is required",
                });
            }

            const { data: tenant, error } =
                await query.single();

            if (error || !tenant) {
                return res.status(404).json({
                    error: "Tenant not found",
                });
            }

            res.json({ tenant });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// AUTH — REGISTER TENANT
// ==========================================

app.post(
    "/api/auth/register-tenant",
    async (req: Request, res: Response) => {
        const {
            phone,
            tempToken,
            businessName,
            username,
            password,
        } = req.body;

        try {
            const payload: any = jwt.verify(
                tempToken,
                JWT_SECRET
            );

            if (
                payload.phone !== phone ||
                payload.purpose !== "otp-verified"
            ) {
                return res.status(401).json({
                    error: "Invalid session",
                });
            }
        } catch (err) {
            return res.status(401).json({
                error: "Token expired.",
            });
        }

        const passwordHash = await bcrypt.hash(
            password,
            12
        );

        const { data: newTenant, error: tenantError } =
            await supabase
                .from("tenants")
                .insert([
                    {
                        phone,
                        business_name: businessName,
                    },
                ])
                .select()
                .single();

        if (tenantError) {
            return res.status(400).json({
                error: tenantError.message,
            });
        }

        const { data: newUser, error: userError } =
            await supabase
                .from("users")
                .insert([
                    {
                        tenant_id: newTenant.id,
                        username,
                        phone,
                        password: passwordHash,
                        role: "admin",
                    },
                ])
                .select()
                .single();

        if (userError) {
            return res.status(400).json({
                error: userError.message,
            });
        }

        const authToken = jwt.sign(
            {
                userId: newUser.id,
                tenantId: newTenant.id,
                role: "admin",
            },
            JWT_SECRET,
            { expiresIn: "7d" }
        );

        res.json({
            authToken,
            user: {
                id: newUser.id,
                username,
                phone,
                role: "admin",
                tenantId: newTenant.id,
            },
        });
    }
);

// ==========================================
// AUTH — LOGIN
// ==========================================

app.post(
    "/api/auth/login",
    async (req: Request, res: Response) => {
        const {
            phone,
            tenantId: clientTenantId,
            business_name,
            username,
            password,
        } = req.body;

        let finalTenantId: string | null =
            clientTenantId || null;

        if (!finalTenantId && phone) {
            const cleanPhone =
                formatPhoneNumber(phone);

            const { data: tenant } = await supabase
                .from("tenants")
                .select("id")
                .eq("phone", cleanPhone)
                .single();

            if (!tenant) {
                return res.status(404).json({
                    error: "Business not found",
                });
            }

            finalTenantId = tenant.id;
        }

        if (!finalTenantId && business_name) {
            const { data: tenant } = await supabase
                .from("tenants")
                .select("id")
                .ilike(
                    "business_name",
                    `%${business_name}%`
                )
                .single();

            if (!tenant) {
                return res.status(404).json({
                    error: "Business not found",
                });
            }

            finalTenantId = tenant.id;
        }

        if (!finalTenantId) {
            return res.status(400).json({
                error: "Could not identify business.",
            });
        }

        const { data: user } = await supabase
            .from("users")
            .select("*")
            .eq("tenant_id", finalTenantId)
            .eq("username", username)
            .single();

        if (!user) {
            return res.status(401).json({
                error: "Invalid credentials",
            });
        }

        const typed = String(password ?? "");
        const stored = String(user.password ?? "");

        const passwordOk =
            stored === typed ||
            (
                /^\$2[abxy]\$/.test(stored) &&
                (await bcrypt.compare(typed, stored))
            );

        if (!passwordOk) {
            return res.status(401).json({
                error: "Invalid credentials",
            });
        }

        const authToken = jwt.sign(
            {
                userId: user.id,
                tenantId: user.tenant_id,
                role: user.role,
            },
            JWT_SECRET,
            { expiresIn: "7d" }
        );

        res.json({
            authToken,
            user: {
                id: user.id,
                username: user.username,
                phone: user.phone,
                email: user.email,
                role: user.role,
                tenant_id: user.tenant_id,
                tenantId: user.tenant_id,
                assigned_courses:
                    user.assigned_courses || [],
                profile_pic: user.profile_pic,
            },
        });
    }
);

// ==========================================
// SMS — BULK/CUSTOM SEND (PREPAID-GATED)
// ==========================================

app.post(
    "/api/sms/send",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const { recipients, message } = req.body;

        if (
            !recipients ||
            !Array.isArray(recipients) ||
            recipients.length === 0
        ) {
            return res.status(400).json({
                error: "Recipients array is required",
            });
        }

        if (!message) {
            return res.status(400).json({
                error: "Message content is required",
            });
        }

        try {
            const formattedRecipients =
                recipients.map((p: string) =>
                    formatPhoneNumber(p)
                );

            const unitPrice = await getActiveUnitPrice(
                _auth.tenantId,
                "sms"
            );

            if (unitPrice > 0) {
                const { data: walletRow } =
                    await supabase
                        .from("wallets")
                        .select("balance_ugx")
                        .eq("tenant_id", _auth.tenantId)
                        .maybeSingle();

                const balance =
                    walletRow?.balance_ugx ?? 0;

                const estimatedCost =
                    formattedRecipients.length *
                    unitPrice;

                if (balance < estimatedCost) {
                    return res.status(402).json({
                        error:
                            `Insufficient wallet balance: UGX ${balance.toLocaleString("en-US")} available, UGX ${estimatedCost.toLocaleString("en-US")} needed for ${formattedRecipients.length} SMS. Load money via MTN MoMo in the Wallet dashboard.`,
                    });
                }
            }

            const finalLogs =
                await sendSmsWithFallback(
                    formattedRecipients,
                    message
                );

            const delivered = finalLogs.filter(
                (log) => log.status === "Success"
            ).length;

            if (delivered > 0 && unitPrice > 0) {
                const charge = await chargeWalletUsage(
                    _auth.tenantId,
                    "sms",
                    delivered,
                    `Bulk SMS — ${delivered} delivered`
                );

                if (!charge.ok) {
                    console.error(
                        "Wallet charge failed for SMS send:",
                        charge.error
                    );
                }
            }

            const logsToInsert = finalLogs.map((log) => ({
                id: randomUUID(),
                tenant_id: _auth.tenantId,
                phone: log.phone,
                message,
                status: log.status,
                sent_at: new Date().toISOString(),
                sent_by: _auth.userId,
            }));

            if (logsToInsert.length > 0) {
                const { error: logError } =
                    await supabase
                        .from("sms_logs")
                        .insert(logsToInsert);

                if (logError) {
                    console.error(
                        "Failed to save SMS logs to Supabase",
                        logError
                    );
                }
            }

            const failedNumbers = logsToInsert.filter(
                (log) => log.status !== "Success"
            );

            if (failedNumbers.length > 0) {
                const failList = failedNumbers
                    .map((f) => `${f.phone} (${f.status})`)
                    .join(", ");

                return res.status(400).json({
                    error: `Some SMS failed: ${failList}`,
                    logs: logsToInsert,
                });
            }

            res.json({
                success: true,
                logs: logsToInsert,
            });
        } catch (error: any) {
            console.error("Bulk SMS Error:", error);

            res.status(500).json({
                error:
                    error.message ||
                    "Failed to send SMS",
            });
        }
    }
);

// ==========================================
// PREPAID WALLET — MTN MoMo TOP-UP & LEDGER
// ==========================================

app.get(
    "/api/wallet/config",
    (req: Request, res: Response) => {
        res.json({
            environment: MTN_TARGET_ENV,
            currency: MTN_CURRENCY,
            configured: momoConfigured(),
            missingVars: momoMissingVars(),
        });
    }
);

app.get(
    "/api/wallet/balance",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;

        try {
            await ensureWallet(_auth.tenantId);

            const { data, error } = await supabase
                .from("wallets")
                .select("*")
                .eq("tenant_id", _auth.tenantId)
                .maybeSingle();

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            if (!data) {
                return res.status(404).json({
                    error:
                        "Wallet not initialized — run wallet_fix.sql in the Supabase SQL Editor.",
                });
            }

            res.json({ wallet: data });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.get(
    "/api/wallet/transactions",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const limit = Math.min(
            Number(req.query.limit) || 60,
            200
        );

        try {
            const { data, error } = await supabase
                .from("wallet_transactions")
                .select("*")
                .eq("tenant_id", _auth.tenantId)
                .order("created_at", {
                    ascending: false,
                })
                .limit(limit);

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({
                transactions: data || [],
            });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.get(
    "/api/wallet/usage",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const limit = Math.min(
            Number(req.query.limit) || 25,
            100
        );

        try {
            const { data, error } = await supabase
                .from("usage_records")
                .select("*, service:billing_services(name, unit_label)")
                .eq("tenant_id", _auth.tenantId)
                .order("created_at", {
                    ascending: false,
                })
                .limit(limit);

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({
                usage: data || [],
            });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.get(
    "/api/wallet/services",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;

        try {
            const { data, error } = await supabase
                .from("billing_services")
                .select("*, rates:billing_rates(rate_ugx, valid_from, valid_to, is_active)")
                .eq("tenant_id", _auth.tenantId)
                .eq("is_active", true)
                .order("name", {
                    ascending: true,
                });

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({
                services: data || [],
            });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.post(
    "/api/wallet/usage",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const { serviceCode, quantity, description } =
            req.body;

        if (
            !serviceCode ||
            !quantity ||
            Number(quantity) <= 0
        ) {
            return res.status(400).json({
                error:
                    "serviceCode and a positive quantity are required",
            });
        }

        const result = await chargeWalletUsage(
            _auth.tenantId,
            String(serviceCode),
            Number(quantity),
            description
                ? String(description)
                : undefined
        );

        if (!result.ok) {
            const insufficient =
                (result.error || "").includes(
                    "INSUFFICIENT_FUNDS"
                );

            return res.status(
                insufficient ? 402 : 400
            ).json({
                error: result.error,
            });
        }

        res.json({ success: true });
    }
);

app.post(
    "/api/wallet/topup",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;

        if (_auth.role !== "admin") {
            return res.status(403).json({
                error:
                    "Only admins can load the wallet.",
            });
        }

        if (!momoConfigured()) {
            return res.status(500).json({
                error:
                    `MTN MoMo is not configured on the server (missing: ${momoMissingVars().join(", ")}). ` +
                    "Add them in Render > Environment > Environment Variables (MTN_MOMO_* aliases are also accepted), then redeploy.",
            });
        }

        const amount = Math.round(
            Number(req.body?.amount)
        );

        const msisdn = normalizeMsisdn(
            String(req.body?.msisdn ?? "")
        );

        const description = String(
            req.body?.description ?? "Wallet top-up"
        ).slice(0, 120);

        if (
            !Number.isFinite(amount) ||
            amount < MIN_TOPUP_UGX
        ) {
            return res.status(400).json({
                error:
                    `Minimum top-up is UGX ${MIN_TOPUP_UGX.toLocaleString("en-US")}.`,
            });
        }

        if (amount > MAX_TOPUP_UGX) {
            return res.status(400).json({
                error:
                    `Maximum single top-up is UGX ${MAX_TOPUP_UGX.toLocaleString("en-US")}.`,
            });
        }

        if (MTN_IS_SANDBOX) {
            if (msisdn.length < 8) {
                return res.status(400).json({
                    error:
                        "Enter a valid payer phone number.",
                });
            }
        } else if (!/^2567\d{8}$/.test(msisdn)) {
            return res.status(400).json({
                error:
                    "Enter a valid MTN Uganda number, e.g. 0772123456.",
            });
        }

        const referenceId = randomUUID();

        const wallet = await ensureWallet(
            _auth.tenantId
        );

        if (!wallet) {
            return res.status(400).json({
                error:
                    "Could not initialize or find this tenant's wallet. Check wallets table and fn_ensure_wallet.",
            });
        }

        const { data: tx, error: txError } =
            await supabase
                .from("wallet_transactions")
                .insert([
                    {
                        wallet_id: wallet.id,
                        tenant_id: _auth.tenantId,
                        transaction_type: "credit",
                        amount,
                        balance_after: wallet.balance,
                        direction: "credit",
                        tx_type: "topup",
                        amount_ugx: amount,
                        status: "pending",
                        provider: "mtn_momo",
                        external_reference: referenceId,
                        payer_msisdn: msisdn,
                        description,
                    },
                ])
                .select()
                .single();

        if (txError) {
            const hint =
                txError.message.includes("wallet_id")
                    ? " — confirm the tenant has a row in wallets and that wallet_fix.sql has been run."
                    : "";

            return res.status(400).json({
                error: txError.message + hint,
            });
        }

        try {
            const token = await getMomoToken();

            const momoRes = await fetch(
                `${MTN_BASE_URL}/collection/v1_0/requesttopay`,
                {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${token}`,
                        "X-Reference-Id": referenceId,
                        "X-Target-Environment":
                            MTN_TARGET_ENV_HEADER,
                        "Ocp-Apim-Subscription-Key":
                            MTN_SUBSCRIPTION_KEY,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                        amount: String(amount),
                        currency: MTN_CURRENCY,
                        externalId: String(tx.id),
                        payer: {
                            partyIdType: "MSISDN",
                            partyId: msisdn,
                        },
                        payerMessage: description,
                        payeeNote: "Prepaid wallet top-up",
                    }),
                }
            );

            if (momoRes.status !== 202) {
                const detail =
                    (await momoRes.text()).slice(0, 200);

                await supabase
                    .from("wallet_transactions")
                    .update({
                        status: "failed",
                        completed_at:
                            new Date().toISOString(),
                        description:
                            `${description} — rejected by MTN: ${detail}`,
                    })
                    .eq("id", tx.id);

                return res.status(502).json({
                    error:
                        `MTN rejected the request (${momoRes.status}). ${detail}`,
                });
            }
        } catch (e: any) {
            await supabase
                .from("wallet_transactions")
                .update({
                    status: "failed",
                    completed_at:
                        new Date().toISOString(),
                    description:
                        `${description} — error: ${String(e?.message || e).slice(0, 180)}`,
                })
                .eq("id", tx.id);

            return res.status(502).json({
                error:
                    `Could not reach MTN: ${e?.message || e}`,
            });
        }

        res.json({
            referenceId,
            transactionId: tx.id,
            status: "PENDING",
            environment: MTN_TARGET_ENV,
            currency: MTN_CURRENCY,
            message:
                `Approval prompt sent to ${msisdn}. Enter your MoMo PIN to approve.`,
        });
    }
);

app.post(
    "/api/wallet/topup/status",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;

        const reference = String(
            req.body?.reference ?? ""
        );

        if (
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference)
        ) {
            return res.status(400).json({
                error: "Invalid reference.",
            });
        }

        const { data: rows, error: txError } =
            await supabase
                .from("wallet_transactions")
                .select("id, status, provider_tx_id")
                .eq("external_reference", reference)
                .eq("tenant_id", _auth.tenantId)
                .limit(1);

        if (txError) {
            return res.status(400).json({
                error: txError.message,
            });
        }

        if (!rows || rows.length === 0) {
            return res.status(404).json({
                error: "Unknown reference.",
            });
        }

        const tx = rows[0];

        if (tx.status !== "pending") {
            return res.json({
                status: String(tx.status).toUpperCase(),
                providerTxId:
                    tx.provider_tx_id ?? null,
            });
        }

        if (!momoConfigured()) {
            return res.json({
                status: "PENDING",
            });
        }

        try {
            const token = await getMomoToken();

            const momoRes = await fetch(
                `${MTN_BASE_URL}/collection/v1_0/requesttopay/${reference}`,
                {
                    headers: {
                        Authorization: `Bearer ${token}`,
                        "X-Target-Environment":
                            MTN_TARGET_ENV_HEADER,
                        "Ocp-Apim-Subscription-Key":
                            MTN_SUBSCRIPTION_KEY,
                    },
                }
            );

            if (!momoRes.ok) {
                return res.status(502).json({
                    error:
                        `MTN status check failed (${momoRes.status}).`,
                });
            }

            const st: any = await momoRes.json();

            if (
                st.status === "SUCCESSFUL" ||
                st.status === "FAILED"
            ) {
                const { error: rpcError } =
                    await supabase.rpc(
                        "fn_confirm_topup",
                        {
                            p_reference: reference,
                            p_status: st.status,
                            p_provider_tx_id:
                                st.financialTransactionId ?? null,
                        }
                    );

                if (rpcError) {
                    return res.status(400).json({
                        error: rpcError.message,
                    });
                }

                return res.json({
                    status: st.status,
                    providerTxId:
                        st.financialTransactionId ?? null,
                    reason: st.reason?.code ?? null,
                });
            }

            return res.json({
                status: st.status ?? "PENDING",
            });
        } catch (e: any) {
            return res.status(502).json({
                error:
                    `Could not reach MTN: ${e?.message || e}`,
            });
        }
    }
);

// ==========================================
// DATA API — SECURE LIST ENDPOINTS
// ==========================================

const USERS_COLUMNS =
    "id, tenant_id, username, phone, email, role, assigned_courses, profile_pic, tuition, remuneration, created_at";

interface ListRouteOptions {
    columns?: string;
    filters: string[];
    tenantScoped: boolean;
}

function registerListRoute(
    route: string,
    table: string,
    options: ListRouteOptions
) {
    app.get(
        route,
        requireAuth,
        async (req: Request, res: Response) => {
            const { _auth } = req.body;

            try {
                let query = supabase
                    .from(table)
                    .select(options.columns || "*");

                if (options.tenantScoped) {
                    query = query.eq(
                        "tenant_id",
                        resolveTenantScope(
                            _auth,
                            req.query.tenant_id
                        )
                    );
                }

                for (const filter of options.filters) {
                    const value = req.query[filter];

                    if (value) {
                        query = query.eq(
                            filter,
                            value as string
                        );
                    }
                }

                const { data, error } = await query;

                if (error) {
                    return res.status(400).json({
                        error: error.message,
                    });
                }

                res.json(data ?? []);
            } catch (error: any) {
                res.status(500).json({
                    error: error.message,
                });
            }
        }
    );
}

registerListRoute(
    "/api/data/users",
    "users",
    {
        columns: USERS_COLUMNS,
        filters: ["id"],
        tenantScoped: true,
    }
);

registerListRoute(
    "/api/data/courses",
    "courses",
    {
        filters: ["id"],
        tenantScoped: true,
    }
);

registerListRoute(
    "/api/data/enrollments",
    "enrollments",
    {
        filters: ["user_id", "course_id", "role"],
        tenantScoped: true,
    }
);

registerListRoute(
    "/api/data/course_materials",
    "course_materials",
    {
        filters: ["course_id", "id"],
        tenantScoped: true,
    }
);

registerListRoute(
    "/api/data/assignments",
    "assignments",
    {
        filters: ["course_id", "id"],
        tenantScoped: true,
    }
);

registerListRoute(
    "/api/data/assignment_fields",
    "assignment_fields",
    {
        filters: ["assignment_id"],
        tenantScoped: false,
    }
);

registerListRoute(
    "/api/data/assignment_submissions",
    "assignment_submissions",
    {
        filters: ["assignment_id", "user_id"],
        tenantScoped: false,
    }
);

registerListRoute(
    "/api/data/schedules",
    "schedules",
    {
        filters: ["course_id"],
        tenantScoped: true,
    }
);

registerListRoute(
    "/api/data/live_presentations",
    "live_presentations",
    {
        filters: ["course_id"],
        tenantScoped: true,
    }
);

registerListRoute(
    "/api/data/live_sessions",
    "live_sessions",
    {
        filters: ["course_id"],
        tenantScoped: true,
    }
);

registerListRoute(
    "/api/data/allowed_speakers",
    "allowed_speakers",
    {
        filters: ["user_id"],
        tenantScoped: true,
    }
);

// ==========================================
// COURSE MATERIALS — SECURE WRITE API
// Trainers upload; trainers/admins edit and delete.
// All writes use the server-side service-role client.
// ==========================================

const MATERIAL_UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function canManageMaterials(role: string): boolean {
    return role === "trainer" || role === "admin";
}

function normalizeMaterialPayload(
    material: any,
    auth: any,
    existing?: any
): Record<string, any> {
    return {
        id: material.id,
        tenant_id: auth.tenantId,
        course_id:
            material.course_id || material.courseId,
        title: String(material.title || "").trim(),
        description: material.description ?? null,
        file_name:
            material.file_name ??
            material.fileName ??
            null,
        file_type:
            material.file_type ??
            material.fileType ??
            null,

        // Preserve the original uploader when an admin edits.
        uploaded_by:
            existing?.uploaded_by ?? auth.userId,

        uploaded_at:
            existing?.uploaded_at ??
            material.uploaded_at ??
            material.uploadedAt ??
            new Date().toISOString(),

        presentation_order: Number(
            material.presentation_order ??
            material.presentationOrder ??
            0
        ),

        file_url:
            material.file_url ??
            material.fileUrl ??
            null,

        allow_download:
            material.allow_download ??
            material.allowDownload ??
            true,

        is_presentation:
            material.is_presentation ??
            material.isPresentation ??
            false,

        synced: true,
        updated_at: new Date().toISOString(),
    };
}

async function verifyMaterialCourse(
    courseId: string,
    tenantId: string
): Promise<boolean> {
    const { data, error } = await supabase
        .from("courses")
        .select("id")
        .eq("id", courseId)
        .eq("tenant_id", tenantId)
        .maybeSingle();

    if (error) {
        console.error(
            "Course ownership check failed:",
            error.message
        );

        throw new Error(
            "Could not verify course ownership."
        );
    }

    return Boolean(data);
}

// ------------------------------------------
// CREATE / UPDATE MATERIALS
// POST /api/materials/upsert
//
// New material: trainer only.
// Existing material: trainer or admin.
// ------------------------------------------

app.post(
    "/api/materials/upsert",
    requireAuth,
    async (req: Request, res: Response) => {
        const auth = req.body._auth;

        if (
            !auth?.tenantId ||
            !auth?.userId ||
            !auth?.role
        ) {
            return res.status(401).json({
                error: "Invalid authentication context.",
            });
        }

        if (!canManageMaterials(auth.role)) {
            return res.status(403).json({
                error:
                    "Only trainers and admins can manage course materials.",
            });
        }

        const materials = Array.isArray(req.body.materials)
            ? req.body.materials
            : req.body.material
                ? [req.body.material]
                : [];

        if (
            materials.length === 0 ||
            materials.some((material: any) => !material)
        ) {
            return res.status(400).json({
                error: "At least one material is required.",
            });
        }

        if (materials.length > 100) {
            return res.status(400).json({
                error:
                    "A maximum of 100 materials can be synced at once.",
            });
        }

        try {
            const rows: Record<string, any>[] = [];

            for (const material of materials) {
                const id = String(material.id || "");

                const courseId = String(
                    material.course_id ||
                    material.courseId ||
                    ""
                );

                if (!MATERIAL_UUID_REGEX.test(id)) {
                    return res.status(400).json({
                        error: `Invalid material ID: ${id}`,
                    });
                }

                if (!MATERIAL_UUID_REGEX.test(courseId)) {
                    return res.status(400).json({
                        error:
                            `Invalid course ID for material ${id}.`,
                    });
                }

                if (!String(material.title || "").trim()) {
                    return res.status(400).json({
                        error:
                            `Material ${id} requires a title.`,
                    });
                }

                const {
                    data: existing,
                    error: existingError,
                } = await supabase
                    .from("course_materials")
                    .select(
                        "id, tenant_id, uploaded_by, uploaded_at"
                    )
                    .eq("id", id)
                    .maybeSingle();

                if (existingError) {
                    throw new Error(
                        existingError.message
                    );
                }

                if (
                    existing &&
                    existing.tenant_id !== auth.tenantId
                ) {
                    return res.status(403).json({
                        error:
                            "You cannot modify another tenant's material.",
                    });
                }

                // Admins can edit existing materials but cannot upload.
                if (
                    !existing &&
                    auth.role !== "trainer"
                ) {
                    return res.status(403).json({
                        error:
                            "Only trainers can upload new course materials.",
                    });
                }

                const courseBelongsToTenant =
                    await verifyMaterialCourse(
                        courseId,
                        auth.tenantId
                    );

                if (!courseBelongsToTenant) {
                    return res.status(403).json({
                        error:
                            "The selected course does not belong to your business.",
                    });
                }

                rows.push(
                    normalizeMaterialPayload(
                        material,
                        auth,
                        existing
                    )
                );
            }

            const { data, error } = await supabase
                .from("course_materials")
                .upsert(rows, {
                    onConflict: "id",
                })
                .select("*");

            if (error) {
                console.error(
                    "Material upsert failed:",
                    error
                );

                return res.status(400).json({
                    error: error.message,
                });
            }

            return res.json({
                success: true,
                materials: data || [],
            });
        } catch (error: any) {
            console.error(
                "Material upsert error:",
                error
            );

            return res.status(500).json({
                error:
                    error.message ||
                    "Material sync failed.",
            });
        }
    }
);

// ------------------------------------------
// DELETE MATERIAL
// DELETE /api/materials/delete
//
// Trainers and admins may delete.
// Trainees cannot delete.
// ------------------------------------------

app.delete(
    "/api/materials/delete",
    requireAuth,
    async (req: Request, res: Response) => {
        const auth = req.body._auth;

        const id = String(
            req.body.id ||
            req.query.id ||
            ""
        );

        if (
            !auth?.tenantId ||
            !auth?.role
        ) {
            return res.status(401).json({
                error: "Invalid authentication context.",
            });
        }

        if (!canManageMaterials(auth.role)) {
            return res.status(403).json({
                error:
                    "You are not allowed to delete course materials.",
            });
        }

        if (!MATERIAL_UUID_REGEX.test(id)) {
            return res.status(400).json({
                error: "A valid material ID is required.",
            });
        }

        try {
            const {
                data: existing,
                error: lookupError,
            } = await supabase
                .from("course_materials")
                .select("id, tenant_id")
                .eq("id", id)
                .maybeSingle();

            if (lookupError) {
                return res.status(400).json({
                    error: lookupError.message,
                });
            }

            if (!existing) {
                return res.status(404).json({
                    error: "Material not found.",
                });
            }

            if (existing.tenant_id !== auth.tenantId) {
                return res.status(403).json({
                    error:
                        "You cannot delete another tenant's material.",
                });
            }

            const {
                data: deletedRows,
                error: deleteError,
            } = await supabase
                .from("course_materials")
                .delete()
                .eq("id", id)
                .eq("tenant_id", auth.tenantId)
                .select("id");

            if (deleteError) {
                return res.status(400).json({
                    error: deleteError.message,
                });
            }

            if (!deletedRows || deletedRows.length === 0) {
                return res.status(404).json({
                    error: "Material was not deleted.",
                });
            }

            return res.json({
                success: true,
                id,
            });
        } catch (error: any) {
            console.error(
                "Material delete error:",
                error
            );

            return res.status(500).json({
                error:
                    error.message ||
                    "Material deletion failed.",
            });
        }
    }
);

// ==========================================
// TRAINEE COURSE CONTENT
// ==========================================

app.get(
    "/api/data/trainee-course-contents",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const { course_id } = req.query;

        if (!course_id) {
            return res.status(400).json({
                error: "Course ID is required",
            });
        }

        try {
            const {
                data: enrollment,
                error: enError,
            } = await supabase
                .from("enrollments")
                .select("id")
                .eq("user_id", _auth.userId)
                .eq("course_id", course_id)
                .eq("tenant_id", _auth.tenantId)
                .single();

            if (enError || !enrollment) {
                return res.status(403).json({
                    error:
                        "Not enrolled in this course",
                });
            }

            const [
                materialsRes,
                assignmentsRes,
            ] = await Promise.all([
                supabase
                    .from("course_materials")
                    .select("*")
                    .eq("course_id", course_id)
                    .eq("tenant_id", _auth.tenantId),

                supabase
                    .from("assignments")
                    .select("*")
                    .eq("course_id", course_id)
                    .eq("tenant_id", _auth.tenantId),
            ]);

            if (materialsRes.error) {
                return res.status(400).json({
                    error: materialsRes.error.message,
                });
            }

            if (assignmentsRes.error) {
                return res.status(400).json({
                    error: assignmentsRes.error.message,
                });
            }

            res.json({
                materials: materialsRes.data || [],
                assignments: assignmentsRes.data || [],
            });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// USER CRUD
// ==========================================

app.get(
    "/api/users/list",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const { tenant_id } = req.query;

        try {
            const { data, error } = await supabase
                .from("users")
                .select(USERS_COLUMNS)
                .eq(
                    "tenant_id",
                    resolveTenantScope(_auth, tenant_id)
                );

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({ users: data });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.post(
    "/api/users/create",
    requireAuth,
    async (req: Request, res: Response) => {
        const {
            _auth,
            id,
            username,
            phone,
            email,
            password,
            role,
            assigned_courses,
            profile_pic,
            tuition,
            remuneration,
        } = req.body;

        if (!username || !password) {
            return res.status(400).json({
                error:
                    "Username and password required",
            });
        }

        try {
            if (phone) {
                const cleanPhone =
                    formatPhoneNumber(phone);

                const { data: existingPhoneUser } =
                    await supabase
                        .from("users")
                        .select(
                            "id, username, tenant_id"
                        )
                        .eq("phone", cleanPhone)
                        .single();

                if (existingPhoneUser) {
                    if (
                        existingPhoneUser.tenant_id !==
                        _auth.tenantId
                    ) {
                        return res.status(409).json({
                            error:
                                "Phone registered to different business.",
                        });
                    }

                    return res.status(409).json({
                        error:
                            `Phone used by "${existingPhoneUser.username}".`,
                    });
                }
            }

            const passwordHash = await bcrypt.hash(
                password,
                12
            );

            const { data, error } = await supabase
                .from("users")
                .insert([
                    {
                        id,
                        tenant_id: _auth.tenantId,
                        username,
                        phone: phone || null,
                        email: email || null,
                        password: passwordHash,
                        role: role || "user",
                        assigned_courses:
                            assigned_courses || [],
                        profile_pic: profile_pic || null,
                        tuition:
                            tuition || {
                                expected: 0,
                                paid: 0,
                            },
                        remuneration:
                            remuneration || {
                                net_salary: 0,
                                per_diem: 0,
                            },
                        synced: true,
                    },
                ])
                .select()
                .single();

            if (error) {
                if (error.message.includes("duplicate")) {
                    return res.status(409).json({
                        error: "Username exists.",
                    });
                }

                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({ user: data });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.post(
    "/api/users/upsert",
    requireAuth,
    async (req: Request, res: Response) => {
        const {
            _auth,
            id,
            username,
            phone,
            email,
            password,
            role,
            assigned_courses,
            profile_pic,
            tuition,
            remuneration,
        } = req.body;

        if (!username) {
            return res.status(400).json({
                error: "Username required",
            });
        }

        try {
            const userData: any = {
                id,
                tenant_id: _auth.tenantId,
                username,
                phone: phone || null,
                email: email || null,
                role: role || "user",
                assigned_courses:
                    assigned_courses || [],
                profile_pic: profile_pic || null,
                tuition:
                    tuition || {
                        expected: 0,
                        paid: 0,
                    },
                remuneration:
                    remuneration || {
                        net_salary: 0,
                        per_diem: 0,
                    },
                synced: true,
            };

            if (password) {
                userData.password =
                    await bcrypt.hash(password, 12);
            }

            const { data, error } = await supabase
                .from("users")
                .upsert(userData, {
                    onConflict: "id",
                })
                .select()
                .single();

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({ user: data });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.put(
    "/api/users/update",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth, id, ...updates } = req.body;

        if (!id) {
            return res.status(400).json({
                error: "User ID required",
            });
        }

        try {
            const cleanUpdates: any = {
                synced: true,
            };

            if (updates.username !== undefined) {
                cleanUpdates.username = updates.username;
            }

            if (updates.phone !== undefined) {
                cleanUpdates.phone = updates.phone;
            }

            if (updates.email !== undefined) {
                cleanUpdates.email = updates.email;
            }

            if (
                updates.assigned_courses !== undefined
            ) {
                cleanUpdates.assigned_courses =
                    updates.assigned_courses;
            }

            if (updates.profile_pic !== undefined) {
                cleanUpdates.profile_pic =
                    updates.profile_pic;
            }

            if (updates.tuition !== undefined) {
                cleanUpdates.tuition = updates.tuition;
            }

            if (
                updates.remuneration !== undefined
            ) {
                cleanUpdates.remuneration =
                    updates.remuneration;
            }

            if (updates.role !== undefined) {
                cleanUpdates.role = updates.role;
            }

            if (updates.password) {
                cleanUpdates.password =
                    await bcrypt.hash(
                        updates.password,
                        12
                    );
            }

            const { data, error } = await supabase
                .from("users")
                .update(cleanUpdates)
                .eq("id", id)
                .eq("tenant_id", _auth.tenantId)
                .select();

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            if (!data || data.length === 0) {
                return res.status(404).json({
                    error: "User not found",
                });
            }

            res.json({ user: data[0] });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.post(
    "/api/users/change-password",
    requireAuth,
    async (req: Request, res: Response) => {
        const {
            _auth,
            id,
            newPassword,
        } = req.body;

        if (!id || !newPassword) {
            return res.status(400).json({
                error:
                    "User ID and new password required",
            });
        }

        try {
            const passwordHash = await bcrypt.hash(
                newPassword,
                12
            );

            const { error } = await supabase
                .from("users")
                .update({
                    password: passwordHash,
                    synced: true,
                })
                .eq("id", id)
                .eq("tenant_id", _auth.tenantId);

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.post(
    "/api/users/delete",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth, id } = req.body;

        if (!id) {
            return res.status(400).json({
                error: "User ID required",
            });
        }

        try {
            await supabase
                .from("enrollments")
                .delete()
                .eq("user_id", id)
                .eq("tenant_id", _auth.tenantId);

            const { error } = await supabase
                .from("users")
                .delete()
                .eq("id", id)
                .eq("tenant_id", _auth.tenantId);

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// ENROLLMENTS SYNC
// ==========================================

app.put(
    "/api/enrollments/sync",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth, enrollments } = req.body;

        if (!Array.isArray(enrollments)) {
            return res.status(400).json({
                error: "Enrollments array required",
            });
        }

        try {
            const errors: string[] = [];

            for (const en of enrollments) {
                const userId =
                    en.user_id || en.userId;

                const courseId =
                    en.course_id || en.courseId;

                let userRole = en.role;

                if (!userRole && userId) {
                    const { data: user } =
                        await supabase
                            .from("users")
                            .select("role")
                            .eq("id", userId)
                            .single();

                    userRole =
                        user?.role === "trainer"
                            ? "trainer"
                            : "trainee";
                }

                const { error } = await supabase
                    .from("enrollments")
                    .upsert(
                        {
                            tenant_id: _auth.tenantId,
                            user_id: userId,
                            course_id: courseId,
                            role: userRole,
                            status: en.status || "active",
                        },
                        {
                            onConflict:
                                "user_id,course_id",
                        }
                    );

                if (error) {
                    errors.push(error.message);
                }
            }

            if (errors.length > 0) {
                return res.status(500).json({
                    error: errors.join(", "),
                });
            }

            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.get(
    "/api/enrollments/list",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const { tenant_id } = req.query;

        try {
            const { data, error } = await supabase
                .from("enrollments")
                .select("*")
                .eq(
                    "tenant_id",
                    resolveTenantScope(_auth, tenant_id)
                );

            if (error) {
                throw new Error(error.message);
            }

            res.json({ enrollments: data });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// SETTINGS
// ==========================================

app.post(
    "/api/settings/upsert",
    requireAuth,
    async (req: Request, res: Response) => {
        const auth = req.body._auth;
        const tenantId = auth?.tenantId;

        if (!tenantId) {
            return res.status(403).json({
                error: "Authenticated tenant not found",
            });
        }

        const {
            business_name,
            address,
            logo,
            login_background,
            startup_image,
            phone,
            email,
            website,
        } = req.body;

        const settingsValues = {
            business_name,
            address,
            logo,
            login_background,
            startup_image,
            phone,
            email,
            website,
            updated_at: new Date().toISOString(),
        };

        try {
            // Update existing settings for this authenticated tenant.
            const { data: updated, error: updateError } =
                await supabase
                    .from("settings")
                    .update(settingsValues)
                    .eq("tenant_id", tenantId)
                    .select()
                    .maybeSingle();

            if (updateError) {
                return res.status(400).json({
                    error: updateError.message,
                });
            }

            if (updated) {
                return res.json({
                    settings: updated,
                });
            }

            // Insert only when this tenant has no settings row.
            const { data: inserted, error: insertError } =
                await supabase
                    .from("settings")
                    .insert({
                        id: randomUUID(),
                        tenant_id: tenantId,
                        ...settingsValues,
                    })
                    .select()
                    .single();

            if (!insertError) {
                return res.json({
                    settings: inserted,
                });
            }

            // Handle a simultaneous insert safely.
            if (insertError.code === "23505") {
                const { data: retried, error: retryError } =
                    await supabase
                        .from("settings")
                        .update(settingsValues)
                        .eq("tenant_id", tenantId)
                        .select()
                        .maybeSingle();

                if (!retryError && retried) {
                    return res.json({
                        settings: retried,
                    });
                }

                return res.status(400).json({
                    error: retryError?.message || insertError.message,
                });
            }

            return res.status(400).json({
                error: insertError.message,
            });
        } catch (error: any) {
            console.error("Settings save failed:", error);

            return res.status(500).json({
                error: error.message || "Failed to save settings",
            });
        }
    }
);
app.get(
    "/api/settings/get",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const { tenant_id } = req.query;

        const targetTenantId =
            tenant_id || _auth.tenantId;

        if (!targetTenantId) {
            return res.status(400).json({
                error: "Tenant ID required",
            });
        }

        try {
            const { data, error } = await supabase
                .from("settings")
                .select("*")
                .eq("tenant_id", targetTenantId)
                .single();

            if (error) {
                return res.status(404).json({
                    error: "No settings found",
                });
            }

            res.json({ settings: data });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.get(
    "/api/settings/public",
    async (req: Request, res: Response) => {
        const { tenant_id } = req.query;

        if (!tenant_id) {
            return res.status(400).json({
                error: "Tenant ID required",
            });
        }

        try {
            const { data, error } = await supabase
                .from("settings")
                .select(
                    "business_name, logo, login_background"
                )
                .eq("tenant_id", tenant_id)
                .single();

            if (error) {
                return res.status(404).json({
                    error: "No settings found",
                });
            }

            res.json({ settings: data });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// COURSE CRUD
// ==========================================

app.post(
    "/api/courses/create",
    requireAuth,
    async (req: Request, res: Response) => {
        const {
            _auth,
            id,
            name,
            description,
            logo,
            tuition_type,
            amount,
            start_date,
            period,
        } = req.body;

        if (!name) {
            return res.status(400).json({
                error: "Course name required",
            });
        }

        try {
            const { data, error } = await supabase
                .from("courses")
                .insert([
                    {
                        id,
                        tenant_id: _auth.tenantId,
                        name,
                        description: description || "",
                        logo: logo || null,
                        tuition_type:
                            tuition_type || "free",
                        amount:
                            parseFloat(amount) || 0,
                        start_date: start_date || null,
                        period: period || null,
                        synced: true,
                    },
                ])
                .select()
                .single();

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({ course: data });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.put(
    "/api/courses/update",
    requireAuth,
    async (req: Request, res: Response) => {
        const {
            _auth,
            id,
            ...updates
        } = req.body;

        if (!id) {
            return res.status(400).json({
                error: "Course ID required",
            });
        }

        try {
            const cleanUpdates: any = {
                synced: true,
            };

            if (updates.name !== undefined) {
                cleanUpdates.name = updates.name;
            }

            if (updates.description !== undefined) {
                cleanUpdates.description =
                    updates.description;
            }

            if (updates.logo !== undefined) {
                cleanUpdates.logo = updates.logo;
            }

            if (updates.tuition_type !== undefined) {
                cleanUpdates.tuition_type =
                    updates.tuition_type;
            }

            if (updates.amount !== undefined) {
                cleanUpdates.amount =
                    parseFloat(updates.amount) || 0;
            }

            if (updates.start_date !== undefined) {
                cleanUpdates.start_date =
                    updates.start_date;
            }

            if (updates.period !== undefined) {
                cleanUpdates.period = updates.period;
            }

            const { data, error } = await supabase
                .from("courses")
                .update(cleanUpdates)
                .eq("id", id)
                .eq("tenant_id", _auth.tenantId)
                .select();

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            if (!data || data.length === 0) {
                return res.status(404).json({
                    error: "Course not found",
                });
            }

            res.json({ course: data[0] });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

app.post(
    "/api/courses/delete",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth, id } = req.body;

        if (!id) {
            return res.status(400).json({
                error: "Course ID required",
            });
        }

        try {
            await supabase
                .from("schedules")
                .delete()
                .eq("course_id", id)
                .eq("tenant_id", _auth.tenantId);

            await supabase
                .from("enrollments")
                .delete()
                .eq("course_id", id)
                .eq("tenant_id", _auth.tenantId);

            const { error } = await supabase
                .from("courses")
                .delete()
                .eq("id", id)
                .eq("tenant_id", _auth.tenantId);

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({ success: true });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// DATA SYNC PULL
// ==========================================

app.get(
    "/api/sync/pull",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const { tenant_id } = req.query;

        const targetTenantId = resolveTenantScope(
            _auth,
            tenant_id
        );

        try {
            const [
                usersRes,
                coursesRes,
                enrollmentsRes,
                materialsRes,
                assignmentsRes,
                schedulesRes,
                smsLogsRes,
            ] = await Promise.all([
                supabase
                    .from("users")
                    .select(USERS_COLUMNS)
                    .eq("tenant_id", targetTenantId),

                supabase
                    .from("courses")
                    .select("*")
                    .eq("tenant_id", targetTenantId),

                supabase
                    .from("enrollments")
                    .select("*")
                    .eq("tenant_id", targetTenantId),

                supabase
                    .from("course_materials")
                    .select("*")
                    .eq("tenant_id", targetTenantId),

                supabase
                    .from("assignments")
                    .select("*")
                    .eq("tenant_id", targetTenantId),

                supabase
                    .from("schedules")
                    .select("*")
                    .eq("tenant_id", targetTenantId),

                supabase
                    .from("sms_logs")
                    .select("*")
                    .eq("tenant_id", targetTenantId),
            ]);

            // Surface errors rather than silently returning incomplete data.
            const failedQuery = [
                usersRes,
                coursesRes,
                enrollmentsRes,
                materialsRes,
                assignmentsRes,
                schedulesRes,
                smsLogsRes,
            ].find((result) => result.error);

            if (failedQuery?.error) {
                return res.status(400).json({
                    error: failedQuery.error.message,
                });
            }

            res.json({
                users: usersRes.data || [],
                courses: coursesRes.data || [],
                enrollments: enrollmentsRes.data || [],
                course_materials:
                    materialsRes.data || [],
                assignments: assignmentsRes.data || [],
                schedules: schedulesRes.data || [],
                smsLogs: smsLogsRes.data || [],
            });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// SYNC ENGINE — USERS & SMS LOG ROUTES
// ==========================================

// ==========================================
// SYNC — PUSH LOCAL USERS (batch upsert)
// ==========================================

app.post(
    "/api/sync/push-users",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth, users } = req.body;

        if (!Array.isArray(users) || users.length === 0) {
            return res.status(400).json({
                error: "users array required",
            });
        }

        if (users.length > 100) {
            return res.status(400).json({
                error:
                    "A maximum of 100 users can be synced at once.",
            });
        }

        // sync.ts expects: 2xx + { failed: [] } on success; any entry in
        // `failed` keeps the chunk pending for retry.
        const failed: Array<{
            id: string;
            error: string;
        }> = [];

        // Admins/trainers may push any row in their tenant. Everyone else
        // (a trainee whose own profile row is dirty) may push ONLY their own
        // row, keep their JWT role, and cannot touch money fields or
        // enrollments — otherwise a trainee token could mint accounts.
        const isPrivileged =
            _auth.role === "admin" ||
            _auth.role === "trainer";

        for (const raw of users) {
            const id = String(raw?.id || "");
            const username = String(
                raw?.username || ""
            ).trim();

            if (!id || !username) {
                failed.push({
                    id: id || "(missing id)",
                    error: "id and username required",
                });

                continue;
            }

            if (
                !isPrivileged &&
                id !== String(_auth.userId)
            ) {
                failed.push({
                    id,
                    error:
                        "Only your own profile can be synced from this account",
                });

                continue;
            }

            // Accept both the Dexie (camelCase) and cloud (snake_case) row
            // shapes — the sync engine sends whichever produced the row.
            const assignedCourses =
                raw.assigned_courses ??
                raw.assignedCourses ??
                [];

            const row: Record<string, any> = {
                id,
                // Tenant ALWAYS comes from the verified JWT, never the client.
                tenant_id: _auth.tenantId,
                username,
                phone: raw.phone ?? null,
                email: raw.email ?? null,
                role: isPrivileged
                    ? String(raw.role || "user")
                    : String(_auth.role),
                assigned_courses: isPrivileged
                    ? Array.isArray(assignedCourses)
                        ? assignedCourses
                        : []
                    : [],
                profile_pic:
                    raw.profile_pic ??
                    raw.profilePic ??
                    null,
                synced: true,
            };

            if (isPrivileged) {
                if (raw.tuition !== undefined) {
                    row.tuition = raw.tuition;
                }

                if (
                    raw.remuneration !== undefined
                ) {
                    row.remuneration = raw.remuneration;
                }
            }

            // Password: pass through rows that are already bcrypt hashes;
            // hash plaintext once, server-side. Rows without a password
            // leave the stored one untouched (upsert only updates the
            // columns it receives).
            const password = raw?.password
                ? String(raw.password)
                : "";

            if (password) {
                row.password = /^\$2[abxy]\$/.test(
                    password
                )
                    ? password
                    : await bcrypt.hash(password, 12);
            }

            const { error } = await supabase
                .from("users")
                .upsert(row, {
                    onConflict: "id",
                });

            if (error) {
                failed.push({
                    id,
                    error: error.message,
                });
            }
        }

        if (failed.length > 0) {
            return res.json({ ok: false, failed });
        }

        res.json({ ok: true, failed: [] });
    }
);

// ==========================================
// SMS LOGS — PUSH QUEUED LOCAL LOGS
// ==========================================

// Contract (supabase.ts syncUnsyncedSmsLogs): body { logs: [...] } with
// id / phone / message / status / sent_at — the server supplies tenant_id
// and sent_by from the verified JWT. Any 2xx marks the rows synced.
app.post(
    "/api/sms/logs/sync",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;
        const { logs } = req.body;

        if (!Array.isArray(logs) || logs.length === 0) {
            return res.status(400).json({
                error: "logs array required",
            });
        }

        if (logs.length > 500) {
            return res.status(400).json({
                error:
                    "A maximum of 500 SMS logs can be synced at once.",
            });
        }

        const rows: Array<Record<string, any>> = [];

        for (const log of logs) {
            const id = String(log?.id || "");

            if (!id) {
                return res.status(400).json({
                    error:
                        "Every SMS log requires an id.",
                });
            }

            rows.push({
                id,
                tenant_id: _auth.tenantId,
                phone: String(log.phone || "").trim(),
                message: String(log.message || ""),
                status: String(log.status || "Success"),
                sent_at:
                    log.sent_at ||
                    new Date().toISOString(),
                sent_by: _auth.userId,
            });
        }

        const { error } = await supabase
            .from("sms_logs")
            .upsert(rows, {
                onConflict: "id",
            });

        if (error) {
            return res.status(400).json({
                error: error.message,
            });
        }

        res.json({ ok: true, synced: rows.length });
    }
);

// ==========================================
// SMS LOGS — PULL HISTORY
// ==========================================

// Contract (supabase.ts pullRemoteSmsLogs): GET with ?limit=1000, response
// { logs: [...] }. Tenant scope comes from the JWT, not the query string.
app.get(
    "/api/sms/logs",
    requireAuth,
    async (req: Request, res: Response) => {
        const { _auth } = req.body;

        const limit = Math.min(
            Number(req.query.limit) || 1000,
            1000
        );

        try {
            const { data, error } = await supabase
                .from("sms_logs")
                .select("*")
                .eq("tenant_id", _auth.tenantId)
                .order("sent_at", {
                    ascending: false,
                })
                .limit(limit);

            if (error) {
                return res.status(400).json({
                    error: error.message,
                });
            }

            res.json({ logs: data || [] });
        } catch (error: any) {
            res.status(500).json({
                error: error.message,
            });
        }
    }
);

// ==========================================
// API NOT FOUND
// ==========================================

app.use(
    (req: Request, res: Response) => {
        res.status(404).json({
            error:
                `API route not found: ${req.method} ${req.path}`,
        });
    }
);

// ==========================================
// START SERVER
// ==========================================

app.listen(
    PORT,
    "0.0.0.0",
    () => console.log(
        `Server running on port ${PORT}`
    )
);

