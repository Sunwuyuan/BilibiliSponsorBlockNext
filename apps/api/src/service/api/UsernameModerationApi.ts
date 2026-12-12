import axios from "axios";
import * as readline from "readline";
import { Readable } from "stream";
import { config } from "../../config";
import { Logger } from "../../utils/logger";

const REQUEST_TIMEOUT_MS = 5000;
const MAX_ATTEMPTS = 2;

const moderationInstruction = `你是一个专业的互联网内容审核员，负责审核用户名是否符合中国法律法规和网络道德规范。

## 审核标准
用户名如包含以下内容则判定为不合规：
1. 色情低俗：包含性器官、性行为等露骨描述
2. 暴力血腥：涉及杀戮、伤害、自残等暴力内容
3. 人身攻击：针对个人或群体的恶意攻击、诽谤
4. 政治敏感：涉及政治人物、敏感政治话题、分裂国家等
5. 辱骂脏话：包含脏话、污言秽语、恶意咒骂
6. 歧视仇恨：基于种族、性别、宗教等的歧视言论
7. 违法犯罪：涉及毒品、赌博、诈骗等违法活动

## 审核要点
- 充分考虑谐音、变形字符、符号替代（如用数字、特殊符号代替敏感词）
- 识别网络流行语、梗文化中的隐晦表达
- 注意繁简转换、拼音缩写等规避手段
- 考虑上下文语境和整体含义

## 输出格式
如果符合规范，请输出 true；如果不符合规范，请输出 false。
请严格按照格式输出，不要包含任何其他内容。`;

function parseModerationResult(result: string): boolean {
    const normalized = result.trim().toLowerCase();
    if (normalized.includes("false")) {
        return false;
    }

    if (normalized.includes("true")) {
        return true;
    }

    throw new Error(`Unexpected username moderation response: ${result}`);
}

async function requestModeration(username: string, headers: Record<string, string>): Promise<boolean> {
    const response = await axios.post(
        config.usernameModerationApiURL,
        {
            model: config.usernameModerationApiModel,
            messages: [
                {
                    role: "system",
                    content: moderationInstruction,
                },
                {
                    role: "user",
                    content: `待审核用户名：${username}`,
                },
            ],
            reasoning_effort: "low",
            stream: true,
        },
        {
            headers,
            responseType: "stream",
            timeout: REQUEST_TIMEOUT_MS,
        },
    );

    const stream = response.data as Readable;
    const streamReader = readline.createInterface({
        input: stream,
        crlfDelay: Infinity,
    });

    let thinking = "";
    let result = "";

    for await (const line of streamReader) {
        const data = line.trim();
        if (!data.startsWith("data:")) {
            continue;
        }

        const payload = data.slice(5).trim();
        if (!payload) {
            continue;
        }

        if (payload === "[DONE]") {
            break;
        }

        try {
            const parsed = JSON.parse(payload);
            const choices = parsed?.choices;

            if (!Array.isArray(choices)) {
                continue;
            }

            for (const choice of choices) {
                const delta = choice?.delta;
                if (typeof delta?.content === "string") {
                    result += delta.content;
                }

                if (typeof delta?.reasoning_content === "string") {
                    thinking += delta.reasoning_content;
                } else if (typeof delta?.reasoning === "string") {
                    thinking += delta.reasoning;
                }
            }
        } catch (error) {
            Logger.warn(`Failed to parse username moderation stream chunk: ${error}`);
        }
    }

    result = result.trim();
    Logger.info(`Username moderation result: ${result}, thinking: ${thinking}`);
    return parseModerationResult(result);
}

export class UsernameModerationApi {
    static async checkNickname(username: string): Promise<boolean> {
        if (!config.usernameModerationApiURL || !config.usernameModerationApiModel) {
            throw new Error("Username moderation API is not configured");
        }

        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
        };

        if (config.usernameModerationApiKey) {
            headers.Authorization = `Bearer ${config.usernameModerationApiKey}`;
        }

        let lastError: unknown;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                return await requestModeration(username, headers);
            } catch (error) {
                lastError = error;
                if (attempt < MAX_ATTEMPTS) {
                    Logger.warn(`Username moderation request failed, retrying once: ${error}`);
                }
            }
        }

        throw lastError;
    }
}
