import type { Page } from 'patchright'
import type { MicrosoftRewardsBot } from '../../../index'
import type { Account } from '../../../interface/Account'
import fs from 'fs'
import { getErrorMessage, getSubtitleMessage, promptInput } from './LoginUtils'

export class CodeLogin {
    private readonly textInputSelector = '[data-testid="codeInputWrapper"]'
    private readonly secondairyInputSelector = 'input[id="otc-confirmation-input"], input[name="otc"]'
    // 新版 Fluent UI「Verify your email / Enter your code」页面：
    // 先要填**完整**辅助邮箱地址（只填本地部分会报 "That doesn't match the alternate email"），
    // 点 Send code 后出现 6 个独立单框 #codeEntry-0…5
    private readonly verifyEmailInput = '#proof-confirmation-email-input'
    private readonly fluentPrimaryButton = 'button[data-testid="primaryButton"]'
    private readonly maxManualSeconds = 60
    private readonly maxManualAttempts = 5
    // 可选：无人值守试运行时，由外部把微软邮箱验证码写入该文件（不设置则完全走原来的 stdin 交互）
    private readonly codeFile = (process.env.MS_REWARDS_EMAIL_CODE_FILE ?? '').trim()
    private readonly codeFileWaitSeconds = Math.max(
        60,
        Number(process.env.MS_REWARDS_EMAIL_CODE_TIMEOUT ?? 900) || 900
    )

    constructor(private bot: MicrosoftRewardsBot) {}

    /**
     * 从文件读取 6 位邮箱验证码。读到后删除文件（消费一次），等待期间写 .waiting 标记便于外部监控。
     * 不在日志里回显验证码内容。
     */
    private async readCodeFromFile(attempt: number): Promise<string | null> {
        const file = this.codeFile
        const marker = file + '.waiting'
        const deadline = Date.now() + this.codeFileWaitSeconds * 1000
        try {
            fs.writeFileSync(
                marker,
                JSON.stringify({ attempt, since: new Date().toISOString(), waitSeconds: this.codeFileWaitSeconds }) + '\n'
            )
        } catch {
            // 标记文件写不了也不影响读取
        }
        this.bot.logger.info(
            this.bot.isMobile,
            'LOGIN-CODE',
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
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN-CODE', 'Read 6-digit code from file (file consumed)')
                    try {
                        fs.unlinkSync(marker)
                    } catch {
                        // ignore
                    }
                    return matched
                }
            } catch {
                // 文件尚未出现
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

    private async fillCode(page: Page, code: string): Promise<boolean> {
        try {
            const visibleInput = await page
                .waitForSelector(this.textInputSelector, { state: 'visible', timeout: 500 })
                .catch(() => null)

            if (visibleInput) {
                await page.keyboard.type(code, { delay: 50 })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN-CODE', 'Filled code input (6 digits)')
                return true
            }

            // 新版 Fluent UI「Enter your code」是 6 个独立单框 #codeEntry-0…5，
            // 没有 codeInputWrapper / otc 输入框。点第一个框后 keyboard.type 会自动逐格跳转。
            const firstCell = await page
                .waitForSelector('#codeEntry-0, [data-testid="codeEntry"] input', { state: 'visible', timeout: 800 })
                .catch(() => null)
            if (firstCell) {
                await firstCell.click().catch(() => {})
                await this.bot.utils.wait(200)
                await page.keyboard.type(code, { delay: 80 })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN-CODE', 'Filled 6-cell code input (6 digits)')
                return true
            }

            const secondairyInput = await page.$(this.secondairyInputSelector)
            if (secondairyInput) {
                await page.keyboard.type(code, { delay: 50 })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN-CODE', 'Filled code input (6 digits)')
                return true
            }

            this.bot.logger.warn(this.bot.isMobile, 'LOGIN-CODE', 'No code input field found')
            return false
        } catch (error) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'LOGIN-CODE',
                `Failed to fill code input: ${error instanceof Error ? error.message : String(error)}`
            )
            return false
        }
    }

    async handle(page: Page, account?: Account): Promise<void> {
        try {
            this.bot.logger.info(this.bot.isMobile, 'LOGIN-CODE', 'Code login authentication requested')

            const emailMessage = await getSubtitleMessage(page)
            if (emailMessage) {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN-CODE', `Page message: "${emailMessage}"`)
            } else {
                this.bot.logger.warn(this.bot.isMobile, 'LOGIN-CODE', 'Unable to retrieve email code destination')
            }

            // 新版 Fluent UI「Verify your email」页：先填完整辅助邮箱再点 Send code，
            // 否则会一直停在同一个页面等不到验证码。
            const needsEmailFirst = await page
                .waitForSelector(this.verifyEmailInput, { state: 'visible', timeout: 800 })
                .then(() => true)
                .catch(() => false)
            if (needsEmailFirst) {
                const recovery = (account?.recoveryEmail ?? '').trim()
                if (!recovery) {
                    this.bot.logger.error(
                        this.bot.isMobile,
                        'LOGIN-CODE',
                        '页面要求填写辅助邮箱，但账号未配置 RECOVERY_EMAIL'
                    )
                    throw new Error('Recovery email required but not configured')
                }
                const filled = await page
                    .locator(this.verifyEmailInput)
                    .fill(recovery)
                    .then(() => true)
                    .catch(() => false)
                this.bot.logger.info(
                    this.bot.isMobile,
                    'LOGIN-CODE',
                    `已填入辅助邮箱（完整地址）: ${filled} | 域名=@${recovery.split('@')[1] ?? '?'}`
                )
                await this.bot.utils.wait(500)
                await page
                    .locator(this.fluentPrimaryButton)
                    .click({ force: true, timeout: 5000 })
                    .catch(() => {})
                this.bot.logger.info(this.bot.isMobile, 'LOGIN-CODE', '"Send code" 已点击，等待验证码输入框')
                await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})
                await page
                    .waitForSelector('#codeEntry-0, [data-testid="codeInputWrapper"]', {
                        state: 'visible',
                        timeout: 20000
                    })
                    .catch(() => {
                        this.bot.logger.warn(this.bot.isMobile, 'LOGIN-CODE', '验证码输入框未在 20s 内出现')
                    })
            }

            for (let attempt = 1; attempt <= this.maxManualAttempts; attempt++) {
                const code = this.codeFile
                    ? await this.readCodeFromFile(attempt)
                    : await promptInput({
                          question: `Enter the 6-digit code (waiting ${this.maxManualSeconds}s): `,
                          timeoutSeconds: this.maxManualSeconds,
                          validate: code => /^\d{6}$/.test(code)
                      })

                if (!code || !/^\d{6}$/.test(code)) {
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LOGIN-CODE',
                        `Invalid or missing code (attempt ${attempt}/${this.maxManualAttempts}) | input length=${code?.length}`
                    )

                    if (attempt === this.maxManualAttempts) {
                        throw new Error('Manual code input failed or timed out')
                    }
                    continue
                }

                const filled = await this.fillCode(page, code)
                if (!filled) {
                    this.bot.logger.error(
                        this.bot.isMobile,
                        'LOGIN-CODE',
                        `Unable to fill code input (attempt ${attempt}/${this.maxManualAttempts})`
                    )

                    if (attempt === this.maxManualAttempts) {
                        throw new Error('Code input field not found')
                    }
                    continue
                }

                await this.bot.utils.wait(500)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})

                // Check if wrong code was entered
                const errorMessage = await getErrorMessage(page)
                if (errorMessage) {
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LOGIN-CODE',
                        `Incorrect code: ${errorMessage} (attempt ${attempt}/${this.maxManualAttempts})`
                    )

                    if (attempt === this.maxManualAttempts) {
                        throw new Error(`Maximum attempts reached: ${errorMessage}`)
                    }

                    // Clear the input field before retrying
                    const inputToClear = await page.$(this.textInputSelector).catch(() => null)
                    if (inputToClear) {
                        await inputToClear.click()
                        await page.keyboard.press('Control+A')
                        await page.keyboard.press('Backspace')
                    }
                    continue
                }

                this.bot.logger.info(this.bot.isMobile, 'LOGIN-CODE', 'Code authentication completed successfully')
                return
            }

            throw new Error(`Code input failed after ${this.maxManualAttempts} attempts`)
        } catch (error) {
            this.bot.logger.error(
                this.bot.isMobile,
                'LOGIN-CODE',
                `Error occurred: ${error instanceof Error ? error.message : String(error)}`
            )
            throw error
        }
    }
}
