import type { Page } from 'patchright'
import type { MicrosoftRewardsBot } from '../../../index'
import type { Account } from '../../../interface/Account'
import fs from 'fs'
import { getErrorMessage, promptInput } from './LoginUtils'

/**
 * 处理微软风控页 `account.live.com/identity/confirm`
 * （"Help us protect your account / We've detected something unusual about this sign-in"）。
 *
 * 为什么需要它：新号首次在新 IP / 新设备上登录时，输完正确密码后微软不会直接放行，
 * 而是跳到该页要求用「辅助邮箱」验证。该页有两种形态（实测 2026-12-05）：
 *
 *   A. 直接给一个输入框，提示 "We'll send a code to 20*****@qq.com. To verify this is your
 *      email, enter it here."（手机上首轮登录常见）
 *   B. 单选列表 + 隐藏部分补全："20*****@qq.com"、"To verify that this is your email address,
 *      complete the hidden part and click Send code"（密码校验通过后常见）
 *
 * 两种形态都要：补全辅助邮箱本地部分 → 点 Send code → 在 `#iOttText` 里填 6 位码。
 * 旧版 Login.ts 不认识这个页面，状态一直 UNKNOWN，40 轮后报
 * `Login timeout: exceeded maximum iterations`（见 memory/identity-confirm-risk.md）。
 *
 * 验证码来源与 GetACodeLogin 一致：优先读 `MS_REWARDS_EMAIL_CODE_FILE` 文件通道
 * （无人值守试运行），没设置才走 stdin 交互。日志不回显验证码。
 */
export class IdentityConfirmLogin {
    private readonly codeInput = '#iOttText'
    private readonly emailLocalInput = '#iProofEmail'
    private readonly emailRadio = '#iProof0'
    private readonly sendCodeButton = '#iSelectProofAction'
    private readonly altCodeLink = '#iSelectProofAlternate'
    private readonly verifyButton = '#iVerifyCodeAction'
    // 形态 A（Fluent UI 版）：整页只有一个邮箱输入框 + 主按钮 "Send code"
    private readonly fluentEmailInput = '#proof-confirmation-email-input'
    private readonly fluentPrimaryButton = 'button[data-testid="primaryButton"]'

    private readonly maxManualSeconds = 60
    private readonly maxManualAttempts = 5
    private readonly codeFile = (process.env.MS_REWARDS_EMAIL_CODE_FILE ?? '').trim()
    private readonly codeFileWaitSeconds = Math.max(
        60,
        Number(process.env.MS_REWARDS_EMAIL_CODE_TIMEOUT ?? 900) || 900
    )

    // 已经点过 Send code 的时间戳。同一个页面不要反复点（微软会报「请求过多」，
    // 而且反复点击会让刚发出的码失效）。2 分钟内只等待、不重发。
    private codeRequestedAt = 0

    constructor(private bot: MicrosoftRewardsBot) {}

    private async bodyText(page: Page): Promise<string> {
        return page
            .evaluate(() => (document.body ? document.body.innerText : ''))
            .catch(() => '')
    }

    private async isVisible(page: Page, selector: string, timeout = 1000): Promise<boolean> {
        return page
            .waitForSelector(selector, { state: 'visible', timeout })
            .then(() => true)
            .catch(() => false)
    }

    /**
     * 从文件读取 6 位验证码（读到即删，等待期间写 .waiting 标记供外部监控）。
     * 与 GetACodeLogin.readCodeFromFile 行为一致，独立实现避免相互耦合。
     */
    private async readCodeFromFile(attempt: number): Promise<string | null> {
        const file = this.codeFile
        const marker = file + '.waiting'
        const deadline = Date.now() + this.codeFileWaitSeconds * 1000
        try {
            fs.writeFileSync(
                marker,
                JSON.stringify({
                    stage: 'identity-confirm',
                    attempt,
                    since: new Date().toISOString(),
                    waitSeconds: this.codeFileWaitSeconds
                }) + '\n'
            )
        } catch {
            // 标记文件写不了也不影响读取
        }
        this.bot.logger.info(
            this.bot.isMobile,
            'LOGIN-CONFIRM',
            `WAITING_FOR_EMAIL_CODE | attempt ${attempt} | file=${file} | timeout=${this.codeFileWaitSeconds}s`
        )

        while (Date.now() < deadline) {
            try {
                const raw = fs.readFileSync(file, 'utf8').trim()
                const matched = /\d{6}/.exec(raw)?.[0]
                if (matched) {
                    try {
                        fs.unlinkSync(file)
                    } catch {
                        // 读到了就用，删除失败不阻断
                    }
                    try {
                        fs.unlinkSync(marker)
                    } catch {
                        // ignore
                    }
                    this.bot.logger.info(
                        this.bot.isMobile,
                        'LOGIN-CONFIRM',
                        'Read 6-digit code from file (file consumed)'
                    )
                    return matched
                }
            } catch {
                // 文件还没出现
            }
            await new Promise(resolve => setTimeout(resolve, 1000))
        }

        try {
            fs.unlinkSync(marker)
        } catch {
            // ignore
        }
        return null
    }

    /**
     * 补全辅助邮箱的本地部分（两种页面形态都要填）。
     * 页面只显示 `20*****@qq.com`，需要把 @ 前面的隐藏部分填进去：
     *   - 形态 A（Fluent UI "Verify your email"）：`#proof-confirmation-email-input` + primaryButton
     *   - 形态 B（旧版单选列表）：先选 `#iProof0`，再填 `#iProofEmail`，点 `#iSelectProofAction`
     */
    private async fillRecoveryLocalPart(page: Page, account: Account): Promise<boolean> {
        const recovery = (account.recoveryEmail ?? '').trim()
        const localPart = recovery.includes('@') ? recovery.split('@')[0] : recovery
        if (!localPart) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'LOGIN-CONFIRM',
                '账号未配置 RECOVERY_EMAIL，无法补全辅助邮箱隐藏部分'
            )
            return false
        }

        // 形态 B：先选中「Email」单选项
        const radio = page.locator(this.emailRadio)
        if (await radio.count()) {
            const ok = await radio
                .check({ force: true })
                .then(() => true)
                .catch(() => false)
            this.bot.logger.info(this.bot.isMobile, 'LOGIN-CONFIRM', `选中「Email」验证方式: ${ok}`)
            await this.bot.utils.wait(800)
        }

        // 形态 A 用 #proof-confirmation-email-input（要填**完整**邮箱地址，实测只填本地部分会报
        // "That doesn't match the alternate email associated with your account"）；
        // 形态 B 用 #iProofEmail（只填本地部分，域名由页面固定显示）。
        const useFluent = await this.isVisible(page, this.fluentEmailInput, 1500)
        const target = useFluent ? this.fluentEmailInput : this.emailLocalInput
        const value = useFluent ? recovery : localPart

        if (!(await this.isVisible(page, target, 5000))) {
            this.bot.logger.warn(this.bot.isMobile, 'LOGIN-CONFIRM', '辅助邮箱输入框不可见')
            return false
        }

        const filled = await page
            .locator(target)
            .fill(value)
            .then(() => true)
            .catch(() => false)
        this.bot.logger.info(
            this.bot.isMobile,
            'LOGIN-CONFIRM',
            `补全辅助邮箱: ${filled} | 输入框=${target} | 模式=${useFluent ? '完整地址' : '仅本地部分'} | 域名=@${recovery.split('@')[1] ?? '?'}`
        )
        await this.bot.utils.wait(800)
        return filled
    }

    /** 点 Send code（或兜底的 I have a code），只点一次 */
    private async requestCode(page: Page, account: Account): Promise<boolean> {
        // 形态 B 的邮箱输入框藏在 class="Hide" 里，未选单选项时不可见，
        // 所以除了「输入框可见」，还要看单选项是否存在（存在就必须先选中再填）。
        const hasRadio = (await page.locator(this.emailRadio).count()) > 0
        const needLocalPart =
            hasRadio ||
            (await this.isVisible(page, this.emailLocalInput, 800)) ||
            (await this.isVisible(page, this.fluentEmailInput, 800))
        if (needLocalPart) {
            await this.fillRecoveryLocalPart(page, account)
        }

        // 形态 B 的 Send code 是 #iSelectProofAction；形态 A 是主按钮 primaryButton
        const sendSelector = (await this.isVisible(page, this.sendCodeButton, 800))
            ? this.sendCodeButton
            : this.fluentPrimaryButton

        const clickedSend = await page
            .locator(sendSelector)
            .click({ force: true, timeout: 5000 })
            .then(() => true)
            .catch(() => false)

        if (clickedSend) {
            this.codeRequestedAt = Date.now()
            this.bot.logger.info(this.bot.isMobile, 'LOGIN-CONFIRM', '"Send code" 已点击，等待微软发送验证码')
            await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})
            await this.bot.utils.wait(2000)
            const err = await getErrorMessage(page)
            if (err) this.bot.logger.warn(this.bot.isMobile, 'LOGIN-CONFIRM', `发送后页面提示: ${err}`)
            return true
        }

        // 兜底：点 "I have a code" 直接进验证码输入页
        const clickedAlt = await page
            .locator(this.altCodeLink)
            .click({ force: true, timeout: 5000 })
            .then(() => true)
            .catch(() => false)
        if (clickedAlt) {
            this.codeRequestedAt = Date.now()
            this.bot.logger.info(this.bot.isMobile, 'LOGIN-CONFIRM', '"I have a code" 已点击')
            await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})
            await this.bot.utils.wait(2000)
            return true
        }

        this.bot.logger.warn(
            this.bot.isMobile,
            'LOGIN-CONFIRM',
            `既没有可点的 Send code 也没有 I have a code，页面文本: ${(await this.bodyText(page)).slice(0, 300).replace(/\s+/g, ' ')}`
        )
        return false
    }

    /** 填 6 位验证码并提交 */
    private async submitCode(page: Page): Promise<boolean> {
        for (let attempt = 1; attempt <= this.maxManualAttempts; attempt++) {
            const code = this.codeFile
                ? await this.readCodeFromFile(attempt)
                : await promptInput({
                      question: `Enter the 6-digit security code (waiting ${this.maxManualSeconds}s): `,
                      timeoutSeconds: this.maxManualSeconds,
                      validate: v => /^\d{6}$/.test(v)
                  })

            if (!code || !/^\d{6}$/.test(code)) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'LOGIN-CONFIRM',
                    `验证码无效或超时 (attempt ${attempt}/${this.maxManualAttempts})`
                )
                if (attempt === this.maxManualAttempts) return false
                continue
            }

            const filled = await page
                .locator(this.codeInput)
                .fill(code)
                .then(() => true)
                .catch(() => false)
            if (!filled) {
                this.bot.logger.warn(this.bot.isMobile, 'LOGIN-CONFIRM', '验证码输入框填写失败')
                if (attempt === this.maxManualAttempts) return false
                continue
            }
            this.bot.logger.info(this.bot.isMobile, 'LOGIN-CONFIRM', '已填入 6 位验证码')

            await this.bot.utils.wait(500)
            const submitted = await page
                .locator(this.verifyButton)
                .click({ force: true, timeout: 5000 })
                .then(() => true)
                .catch(() => false)
            if (!submitted) {
                // 有的版本没有提交按钮，直接回车
                await page.keyboard.press('Enter').catch(() => {})
            }
            await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
            await this.bot.utils.wait(2000)

            const stillOnConfirm = /account\.live\.com/.test(page.url()) && /identity\/confirm/i.test(page.url())
            const err = await getErrorMessage(page)

            if (err) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'LOGIN-CONFIRM',
                    `验证码被拒: ${err} (attempt ${attempt}/${this.maxManualAttempts})`
                )
                await page
                    .locator(this.codeInput)
                    .fill('')
                    .catch(() => {})
                if (attempt === this.maxManualAttempts) return false
                continue
            }

            if (!stillOnConfirm) {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN-CONFIRM', '验证通过，已离开风控页')
                return true
            }

            this.bot.logger.warn(
                this.bot.isMobile,
                'LOGIN-CONFIRM',
                `提交后仍停留在风控页 (attempt ${attempt}/${this.maxManualAttempts})`
            )
        }
        return false
    }

    async handle(page: Page, account: Account): Promise<'ok' | 'error'> {
        try {
            this.bot.logger.info(
                this.bot.isMobile,
                'LOGIN-CONFIRM',
                '检测到微软风控验证页（account.live.com/identity/confirm）'
            )

            // 已经在验证码输入页 → 直接填码
            if (await this.isVisible(page, this.codeInput, 1500)) {
                return (await this.submitCode(page)) ? 'ok' : 'error'
            }

            const recentlyRequested = this.codeRequestedAt > 0 && Date.now() - this.codeRequestedAt < 120_000

            if (!recentlyRequested) {
                const requested = await this.requestCode(page, account)
                if (!requested) {
                    this.bot.logger.error(
                        this.bot.isMobile,
                        'LOGIN-CONFIRM',
                        '无法触发验证码发送，页面可能已变化'
                    )
                    return 'error'
                }
            } else {
                this.bot.logger.info(
                    this.bot.isMobile,
                    'LOGIN-CONFIRM',
                    `已请求过验证码（${Math.round((Date.now() - this.codeRequestedAt) / 1000)}s 前），只等待输入框出现`
                )
            }

            // 等验证码输入框出现（微软偶尔要 10–20s 才切页）
            if (await this.isVisible(page, this.codeInput, 25_000)) {
                return (await this.submitCode(page)) ? 'ok' : 'error'
            }

            this.bot.logger.warn(
                this.bot.isMobile,
                'LOGIN-CONFIRM',
                `已请求验证码，但输入框仍未出现，页面文本: ${(await this.bodyText(page)).slice(0, 300).replace(/\s+/g, ' ')}`
            )
            // 不当作致命错误：下一轮迭代继续等（codeRequestedAt 会阻止重复发送）
            return 'ok'
        } catch (error) {
            this.bot.logger.error(
                this.bot.isMobile,
                'LOGIN-CONFIRM',
                `处理风控页失败: ${error instanceof Error ? error.message : String(error)}`
            )
            return 'error'
        }
    }
}
