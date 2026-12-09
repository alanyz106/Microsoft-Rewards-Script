import type { Page } from 'patchright'
import type { MicrosoftRewardsBot } from '../../index'
import { saveSessionData } from '../../util/Load'

import { MobileAccessLogin } from './methods/MobileAccessLogin'
import { EmailLogin } from './methods/EmailLogin'
import { PasswordlessLogin } from './methods/PasswordlessLogin'
import { TotpLogin } from './methods/Totp2FALogin'
import { CodeLogin } from './methods/GetACodeLogin'
import { RecoveryLogin } from './methods/RecoveryEmailLogin'
import { IdentityConfirmLogin } from './methods/IdentityConfirmLogin'

import type { Account } from '../../interface/Account'

type LoginState =
    | 'EMAIL_INPUT'
    | 'PASSWORD_INPUT'
    | 'SIGN_IN_ANOTHER_WAY'
    | 'SIGN_IN_ANOTHER_WAY_EMAIL'
    | 'PASSKEY_ERROR'
    | 'PASSKEY_VIDEO'
    | 'KMSI_PROMPT'
    | 'LOGGED_IN'
    | 'RECOVERY_EMAIL_INPUT'
    | 'ACCOUNT_LOCKED'
    | 'ERROR_ALERT'
    | '2FA_TOTP'
    | 'LOGIN_PASSWORDLESS'
    | 'GET_A_CODE'
    | 'GET_A_CODE_2'
    | 'REWARDS_ANON_PAGE'
    | 'FIDO_BRIDGE'
    | 'PASSKEY_ENROLL'
    | 'IDENTITY_CONFIRM'
    | 'OTP_CODE_ENTRY'
    | 'UNKNOWN'
    | 'CHROMEWEBDATA_ERROR'

export class Login {
    emailLogin: EmailLogin
    passwordlessLogin: PasswordlessLogin
    totp2FALogin: TotpLogin
    codeLogin: CodeLogin
    recoveryLogin: RecoveryLogin
    identityConfirmLogin: IdentityConfirmLogin

    private readonly selectors = {
        primaryButton: 'button[data-testid="primaryButton"]',
        secondaryButton: 'button[data-testid="secondaryButton"]',
        emailIcon: '[data-testid="tile"]:has(svg path[d*="M5.25 4h13.5a3.25"])',
        emailIconOld: 'img[data-testid="accessibleImg"][src*="picker_verify_email"]',
        recoveryEmail: '[data-testid="proof-confirmation"]',
        passwordIcon: '[data-testid="tile"]:has(svg path[d*="M11.78 10.22a.75.75"])',
        accountLocked: '#serviceAbuseLandingTitle',
        errorAlert: 'div[role="alert"]',
        passwordEntry: '[data-testid="passwordEntry"]',
        emailEntry: 'input#usernameEntry',
        kmsiVideo: '[data-testid="kmsiVideo"]',
        passKeyVideo: '[data-testid="biometricVideo"]',
        passKeyError: '[data-testid="registrationImg"]',
        passwordlessCheck: '[data-testid="deviceShieldCheckmarkVideo"]',
        totpInput: 'input[name="otc"]',
        totpInputOld: 'form[name="OneTimeCodeViewForm"]',
        identityBanner: '[data-testid="identityBanner"]',
        viewFooter: '[data-testid="viewFooter"] >> [role="button"]',
        otherWaysToSignIn: '[data-testid="viewFooter"] span[role="button"]',
        otpCodeEntry: '[data-testid="codeEntry"]',
        backButton: '#back-button',
        bingProfile: '#id_n',
        requestToken: 'input[name="__RequestVerificationToken"]',
        requestTokenMeta: 'meta[name="__RequestVerificationToken"]',
        otpInput: 'div[data-testid="codeEntry"]',
        // 新版 “Get a code to sign in” 页面上的 “Use your password” 链接（见 memory/troubleshooting.md #8）
        useYourPassword: '#idA_PWD_SwitchToPassword',
        // 新版 KMSI 页面的按钮没有 #idSIButton9，只能按文字点
        kmsiYesButton: 'button:has-text("Yes")'
    } as const

    // 可选：强制走「邮箱验证码」登录，完全跳过密码输入。
    // 用途：微软对某些账号返回 "Password sign-in isn't available. Try another method."
    // 或 "too many times" 时，密码通道被临时封禁，只能用验证码登录拿 session。
    //
    // 两种启用方式：
    //   1) export MS_REWARDS_FORCE_EMAIL_CODE=1  —— 全局，对本次运行的所有账号生效；
    //   2) 账号密码留空（.env 里 ACCOUNT_N_PASSWORD 给空值）—— **只对该账号生效**。
    // 第 2 种是 2026-12-09 用户要的「不设密码、纯邮箱验证码」账号的用法：
    // 那种号根本没设过密码，密码页永远过不去，只能走验证码。
    private readonly forceEmailCodeEnv = /^(1|true|yes)$/i.test(
        (process.env.MS_REWARDS_FORCE_EMAIL_CODE ?? "").trim()
    )

    /** 该账号是否只走邮箱验证码登录：全局开关打开，或账号自身没有密码 */
    private emailCodeOnly(account?: Account): boolean {
        return this.forceEmailCodeEnv || !(account?.password ?? "").trim()
    }

    constructor(private bot: MicrosoftRewardsBot) {
        this.emailLogin = new EmailLogin(this.bot)
        this.passwordlessLogin = new PasswordlessLogin(this.bot)
        this.totp2FALogin = new TotpLogin(this.bot)
        this.codeLogin = new CodeLogin(this.bot)
        this.recoveryLogin = new RecoveryLogin(this.bot)
        this.identityConfirmLogin = new IdentityConfirmLogin(this.bot)
    }

    async login(page: Page, account: Account) {
        try {
            this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Starting login process')

            await page
                .goto('https://rewards.bing.com/createuser?idru=%2F&userScenarioId=anonsignin', {
                    waitUntil: 'domcontentloaded'
                })
                .catch(() => {})
            await this.bot.utils.wait(2000)
            await this.bot.browser.utils.reloadBadPage(page)
            await this.bot.browser.utils.disableFido(page)

            const maxIterations = 40
            let iteration = 0
            let previousState: LoginState = 'UNKNOWN'
            let sameStateCount = 0
            let loggedIn = false

            while (iteration < maxIterations) {
                if (page.isClosed()) throw new Error('Page closed unexpectedly')

                iteration++
                this.bot.logger.debug(this.bot.isMobile, 'LOGIN', `State check iteration ${iteration}/${maxIterations}`)

                const state = await this.detectCurrentState(page, account)
                this.bot.logger.debug(this.bot.isMobile, 'LOGIN', `Current state: ${state}`)

                if (state !== previousState && previousState !== 'UNKNOWN') {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', `State transition: ${previousState} → ${state}`)
                }

                // IDENTITY_CONFIRM 要等人工/文件投递验证码，期间不能刷新页面（刷新会让验证码失效）
                if (
                    state === previousState &&
                    state !== 'LOGGED_IN' &&
                    state !== 'UNKNOWN' &&
                    state !== 'IDENTITY_CONFIRM'
                ) {
                    sameStateCount++
                    this.bot.logger.debug(
                        this.bot.isMobile,
                        'LOGIN',
                        `Same state count: ${sameStateCount}/4 for state "${state}"`
                    )
                    if (sameStateCount >= 4) {
                        this.bot.logger.warn(
                            this.bot.isMobile,
                            'LOGIN',
                            `Stuck in state "${state}" for 4 loops, refreshing page`
                        )
                        await page.reload({ waitUntil: 'domcontentloaded' })
                        await this.bot.utils.wait(3000)
                        sameStateCount = 0
                        previousState = 'UNKNOWN'
                        continue
                    }
                } else {
                    sameStateCount = 0
                }
                previousState = state

                if (state === 'LOGGED_IN') {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Successfully logged in')
                    loggedIn = true
                    break
                }

                const shouldContinue = await this.handleState(state, page, account)
                if (!shouldContinue) {
                    throw new Error(`Login failed or aborted at state: ${state}`)
                }

                await this.bot.utils.wait(1000)
            }

            if (!loggedIn) {
                throw new Error('Login timeout: exceeded maximum iterations')
            }

            await this.finalizeLogin(page, account.email)
        } catch (error) {
            this.bot.logger.error(
                this.bot.isMobile,
                'LOGIN',
                `Fatal error: ${error instanceof Error ? error.message : String(error)}`
            )
            throw error
        }
    }

    private async detectCurrentState(page: Page, account?: Account): Promise<LoginState> {
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})

        const url = new URL(page.url())
        this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', `Current URL: ${url.hostname}${url.pathname}`)

        if (url.hostname === 'chromewebdata') {
            this.bot.logger.warn(this.bot.isMobile, 'DETECT-STATE', 'Detected chromewebdata error page')
            return 'CHROMEWEBDATA_ERROR'
        }

        const isLocked = await this.checkSelector(page, this.selectors.accountLocked)
        if (isLocked) {
            this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', 'Account locked selector found')
            return 'ACCOUNT_LOCKED'
        }

        // 微软风控页：新 IP / 新设备首次登录时，密码正确也会被拦到这里要求辅助邮箱验证码。
        // 必须先识别出来，否则一直是 UNKNOWN，40 轮后报 Login timeout
        // （见 memory/identity-confirm-risk.md）
        if (/identity\/confirm/i.test(url.pathname)) {
            this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', 'Identity confirm (risk control) page detected')
            return 'IDENTITY_CONFIRM'
        }

        // Passkey 注册引导页（account.live.com/interrupt/passkey/enroll）：
        // 验证码通过后微软会推这个页面让人注册 passkey。它同样带 identityBanner + primaryButton，
        // 若不先拦下来会被下面的兜底启发式误判成 GET_A_CODE，导致反复发码死循环。
        if (/interrupt\/passkey/i.test(url.pathname) || /passkey\/enroll/i.test(url.pathname)) {
            this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', 'Passkey enroll page detected')
            return 'PASSKEY_ENROLL'
        }

        // 被强制弹到 Passkey/FIDO 桥接页时（"Signing in with your passkey..."），
        // 用 URL 里的 cancelUrl 退回，回到正常的登录选项（见 memory/troubleshooting.md #8）
        if (/bridge\/fido|\/fido\/get/i.test(url.pathname)) {
            this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', 'Passkey/FIDO bridge page detected')
            return 'FIDO_BRIDGE'
        }

        // 新版 KMSI 页面既没有 kmsiVideo 也没有 #idSIButton9，只能靠标题识别（"Stay signed in?"）
        const pageTitle = await page.title().catch(() => '')
        if (/stay signed in|保持登录状态/i.test(pageTitle)) {
            this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', 'KMSI prompt detected by page title')
            return 'KMSI_PROMPT'
        }

        if (url.hostname === 'rewards.bing.com' || url.hostname === 'account.microsoft.com') {
            // /createuser（加入 Rewards / 匿名入口）和 /about（公开页）在**未登录**时也会出现，
            // 直接判定 LOGGED_IN 会让整个登录流程被跳过 → 必须排除。
            // 详见 memory/troubleshooting.md #8（启用 Passkey 的账号 alanyz 就是这样失败的）
            if (/^\/(createuser|about)(\/|$)/i.test(url.pathname)) {
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'DETECT-STATE',
                    `On anonymous rewards page (${url.pathname}) — not treating as logged in`
                )
                return 'REWARDS_ANON_PAGE'
            }

            this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', 'On rewards/account page, assuming logged in')
            return 'LOGGED_IN'
        }

        const stateChecks: Array<[string, LoginState]> = [
            [this.selectors.errorAlert, 'ERROR_ALERT'],
            [this.selectors.passwordEntry, 'PASSWORD_INPUT'],
            [this.selectors.emailEntry, 'EMAIL_INPUT'],
            [this.selectors.recoveryEmail, 'RECOVERY_EMAIL_INPUT'],
            [this.selectors.kmsiVideo, 'KMSI_PROMPT'],
            [this.selectors.passKeyVideo, 'PASSKEY_VIDEO'],
            [this.selectors.passKeyError, 'PASSKEY_ERROR'],
            [this.selectors.passwordIcon, 'SIGN_IN_ANOTHER_WAY'],
            [this.selectors.emailIcon, 'SIGN_IN_ANOTHER_WAY_EMAIL'],
            [this.selectors.emailIconOld, 'SIGN_IN_ANOTHER_WAY_EMAIL'],
            [this.selectors.passwordlessCheck, 'LOGIN_PASSWORDLESS'],
            [this.selectors.totpInput, '2FA_TOTP'],
            [this.selectors.totpInputOld, '2FA_TOTP'],
            [this.selectors.otpCodeEntry, 'OTP_CODE_ENTRY'], // PR 450
            [this.selectors.otpInput, 'OTP_CODE_ENTRY'] // My Fix
        ]

        const results = await Promise.all(
            stateChecks.map(async ([sel, state]) => {
                const visible = await this.checkSelector(page, sel)
                return visible ? state : null
            })
        )

        const visibleStates = results.filter((s): s is LoginState => s !== null)
        if (visibleStates.length > 0) {
            this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', `Visible states: [${visibleStates.join(', ')}]`)
        }

        const [identityBanner, primaryButton, passwordEntry] = await Promise.all([
            this.checkSelector(page, this.selectors.identityBanner),
            this.checkSelector(page, this.selectors.primaryButton),
            this.checkSelector(page, this.selectors.passwordEntry)
        ])

        if (identityBanner && primaryButton && !passwordEntry && !results.includes('2FA_TOTP')) {
            const codeState = account?.password ? 'GET_A_CODE' : 'GET_A_CODE_2'
            this.bot.logger.debug(
                this.bot.isMobile,
                'DETECT-STATE',
                `Get code state detected: ${codeState} (has password: ${!!account?.password})`
            )
            results.push(codeState)
        }

        let foundStates = results.filter((s): s is LoginState => s !== null)

        if (foundStates.length === 0) {
            this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', 'No matching states found')
            return 'UNKNOWN'
        }

        if (foundStates.includes('ERROR_ALERT')) {
            this.bot.logger.debug(
                this.bot.isMobile,
                'DETECT-STATE',
                `ERROR_ALERT found - hostname: ${url.hostname}, has 2FA: ${foundStates.includes('2FA_TOTP')}`
            )
            if (url.hostname !== 'login.live.com') {
                foundStates = foundStates.filter(s => s !== 'ERROR_ALERT')
            }
            if (foundStates.includes('2FA_TOTP')) {
                foundStates = foundStates.filter(s => s !== 'ERROR_ALERT')
            }
            if (foundStates.includes('ERROR_ALERT')) return 'ERROR_ALERT'
        }

        const priorities: LoginState[] = [
            'ACCOUNT_LOCKED',
            'PASSKEY_ENROLL',
            'PASSKEY_VIDEO',
            'PASSKEY_ERROR',
            'KMSI_PROMPT',
            'PASSWORD_INPUT',
            'EMAIL_INPUT',
            'SIGN_IN_ANOTHER_WAY', // Prefer password option over email code
            'SIGN_IN_ANOTHER_WAY_EMAIL',
            'OTP_CODE_ENTRY',
            'GET_A_CODE',
            'GET_A_CODE_2',
            'LOGIN_PASSWORDLESS',
            '2FA_TOTP'
        ]

        for (const priority of priorities) {
            if (foundStates.includes(priority)) {
                this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', `Selected state by priority: ${priority}`)
                return priority
            }
        }

        this.bot.logger.debug(this.bot.isMobile, 'DETECT-STATE', `Returning first found state: ${foundStates[0]}`)
        return foundStates[0] as LoginState
    }

    private async checkSelector(page: Page, selector: string): Promise<boolean> {
        return page
            .waitForSelector(selector, { state: 'visible', timeout: 1000 })
            .then(() => true)
            .catch(() => false)
    }

    private async handleState(state: LoginState, page: Page, account: Account): Promise<boolean> {
        this.bot.logger.debug(this.bot.isMobile, 'HANDLE-STATE', `Processing state: ${state}`)

        switch (state) {
            case 'ACCOUNT_LOCKED': {
                const msg = 'This account has been locked! Remove from config and restart!'
                this.bot.logger.error(this.bot.isMobile, 'LOGIN', msg)
                throw new Error(msg)
            }

            case 'ERROR_ALERT': {
                const alertEl = page.locator(this.selectors.errorAlert)
                const errorMsg = await alertEl.innerText().catch(() => 'Unknown Error')
                this.bot.logger.error(this.bot.isMobile, 'LOGIN', `Account error: ${errorMsg}`)
                throw new Error(`Microsoft login error: ${errorMsg}`)
            }

            case 'LOGGED_IN':
                return true

            case 'REWARDS_ANON_PAGE': {
                // 落在 /createuser 或 /about 说明其实没登录，点页面上的 “Sign in” 真正进入登录流程
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Anonymous Rewards page detected — starting sign-in')

                const clicked = await this.bot.browser.utils.ghostClick(
                    page,
                    'a:has-text("Sign in"), button:has-text("Sign in"), [data-bi-id*="signin" i]'
                )

                if (!clicked) {
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LOGIN',
                        'No "Sign in" control found, navigating to login.live.com directly'
                    )
                    await page
                        .goto('https://login.live.com/', { waitUntil: 'domcontentloaded', timeout: 15000 })
                        .catch(() => {})
                }

                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after anon page sign-in')
                })
                await this.bot.utils.wait(2000)
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Sign-in initiated from anonymous Rewards page')
                return true
            }

            case 'PASSKEY_ENROLL': {
                // Passkey 注册引导页：一律跳过，绝不注册（注册会改变账号登录方式）
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Passkey enroll page — skipping')
                const skipped =
                    (await this.bot.browser.utils.ghostClick(page, 'button:has-text("Skip for now")')) ||
                    (await this.bot.browser.utils.ghostClick(page, 'button:has-text("Skip")')) ||
                    (await this.bot.browser.utils.ghostClick(page, 'a:has-text("Skip for now")')) ||
                    (await this.bot.browser.utils.ghostClick(page, '[role="button"]:has-text("Skip")')) ||
                    (await this.bot.browser.utils.ghostClick(page, 'button:has-text("Not now")')) ||
                    (await this.bot.browser.utils.ghostClick(page, this.selectors.secondaryButton))
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', `Passkey enroll skipped: ${skipped}`)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})
                await this.bot.utils.wait(2000)
                if (!skipped) {
                    // 找不到跳过按钮时退回登录入口重新走，避免卡死
                    await page
                        .goto('https://rewards.bing.com/createuser?idru=%2F&userScenarioId=anonsignin', {
                            waitUntil: 'domcontentloaded',
                            timeout: 20000
                        })
                        .catch(() => {})
                    await this.bot.utils.wait(2000)
                }
                return true
            }

            case 'FIDO_BRIDGE': {
                // "Signing in with your passkey..." 桥接页：用 cancelUrl 退回正常登录选项
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Passkey/FIDO bridge page — falling back')

                let cancelUrl: string | null = null
                try {
                    const u = new URL(page.url())
                    cancelUrl = u.searchParams.get('cancelUrl') ?? u.searchParams.get('cancelurl')
                } catch {
                    cancelUrl = null
                }

                if (cancelUrl) {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Navigating back via cancelUrl')
                    await page.goto(cancelUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
                } else {
                    const wentBack =
                        (await this.bot.browser.utils.ghostClick(page, 'button[aria-label="Back"]')) ||
                        (await this.bot.browser.utils.ghostClick(page, this.selectors.backButton))
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', `Back button used on bridge page: ${wentBack}`)
                }

                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after FIDO fallback')
                })
                await this.bot.utils.wait(2000)
                return true
            }

            case 'IDENTITY_CONFIRM': {
                // 微软风控页：密码已通过，但要求辅助邮箱验证码。
                // 处理逻辑见 methods/IdentityConfirmLogin.ts
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', '风控页需要辅助邮箱验证码，开始处理')
                const result = await this.identityConfirmLogin.handle(page, account)
                if (result === 'error') {
                    throw new Error('Identity confirm (risk control) verification failed')
                }
                await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after identity confirm')
                })
                await this.bot.utils.wait(2000)
                return true
            }

            case 'EMAIL_INPUT': {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Entering email')
                await this.emailLogin.enterEmail(page, account.email)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after email entry')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Email entered successfully')
                return true
            }

            case 'PASSWORD_INPUT': {
                if (this.emailCodeOnly(account)) {
                    // 强制验证码模式却落到密码页：说明微软把密码表单也渲染出来了，
                    // 此时绝不能输密码（无密码账号会直接报错 / 有密码账号会再触发 "too many times"），
                    // 改为点「其他登录方式」。
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LOGIN',
                        'FORCE-EMAIL-CODE: on password page, switching to another sign-in method'
                    )
                    const switched =
                        (await this.bot.browser.utils.ghostClick(page, this.selectors.otherWaysToSignIn)) ||
                        (await this.bot.browser.utils.ghostClick(
                            page,
                            '[role="button"]:has-text("Other ways to sign in"), a:has-text("Other ways")'
                        ))
                    if (switched) {
                        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})
                        await this.bot.utils.wait(1500)
                        return true
                    }
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LOGIN',
                        'FORCE-EMAIL-CODE: could not switch away from password page'
                    )
                    return false
                }
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Entering password')
                await this.emailLogin.enterPassword(page, account.password)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after password entry')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Password entered successfully')
                return true
            }

            case 'GET_A_CODE': {
                // 强制验证码模式：不点 "Use your password"，直接在「获取验证码」页点主按钮，
                // 让微软把 6 位码发到账号邮箱，然后交给 CodeLogin 读文件投递。
                if (this.emailCodeOnly(account)) {
                    this.bot.logger.info(
                        this.bot.isMobile,
                        'LOGIN',
                        'FORCE-EMAIL-CODE enabled — skipping password, sending code to email'
                    )
                    const sent =
                        (await this.bot.browser.utils.ghostClick(page, this.selectors.primaryButton)) ||
                        (await this.bot.browser.utils.ghostClick(
                            page,
                            'button:has-text("Email code"), button:has-text("Send code")'
                        ))
                    if (sent) {
                        this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Code request submitted')
                        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})
                        await this.bot.utils.wait(1500)
                        this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Initiating code login handler')
                        await this.codeLogin.handle(page, account)
                        this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Code login handler completed')
                        return true
                    }
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LOGIN',
                        'FORCE-EMAIL-CODE: no primary button found'
                    )
                    if (this.emailCodeOnly(account)) {
                        // 无密码账号绝不能退回密码路径（"Use your password" 会把流程带进死胡同），
                        // 交给状态机下一轮重新识别（通常是 GET_A_CODE / SIGN_IN_ANOTHER_WAY_EMAIL）。
                        this.bot.logger.warn(
                            this.bot.isMobile,
                            'LOGIN',
                            'FORCE-EMAIL-CODE: 账号未配置密码，跳过密码兜底，等待页面重定向'
                        )
                        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})
                        await this.bot.utils.wait(2000)
                        return true
                    }
                }

                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Attempting to bypass "Get code" page')

                // 0) 新版页面自带 “Use your password” 链接，优先点它（最省事、最可靠）
                const usedPassword =
                    (await this.bot.browser.utils.ghostClick(page, this.selectors.useYourPassword)) ||
                    (await this.bot.browser.utils.ghostClick(
                        page,
                        'a:has-text("Use your password"), [role="button"]:has-text("Use your password")'
                    ))

                if (usedPassword) {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', '"Use your password" clicked')
                    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                        this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after use-password')
                    })
                    await this.bot.utils.wait(1500)
                    return true
                }

                // Try to find "Other ways to sign in" link
                const otherWaysLink = await page
                    .waitForSelector(this.selectors.otherWaysToSignIn, { state: 'visible', timeout: 3000 })
                    .catch(() => null)

                if (otherWaysLink) {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Found "Other ways to sign in" link')
                    await this.bot.browser.utils.ghostClick(page, this.selectors.otherWaysToSignIn)
                    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                        this.bot.logger.debug(
                            this.bot.isMobile,
                            'LOGIN',
                            'Network idle timeout after clicking other ways'
                        )
                    })
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', '"Other ways to sign in" clicked')
                    return true
                }

                // Fallback: try the generic viewFooter selector
                const footerLink = await page
                    .waitForSelector(this.selectors.viewFooter, { state: 'visible', timeout: 2000 })
                    .catch(() => null)

                if (footerLink) {
                    await this.bot.browser.utils.ghostClick(page, this.selectors.viewFooter)
                    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                        this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after footer click')
                    })
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Footer link clicked')
                    return true
                }

                // If no links found, try clicking back button
                const backBtn = await page
                    .waitForSelector(this.selectors.backButton, { state: 'visible', timeout: 2000 })
                    .catch(() => null)

                if (backBtn) {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'No sign in options found, clicking back button')
                    await this.bot.browser.utils.ghostClick(page, this.selectors.backButton)
                    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                        this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after back button')
                    })
                    return true
                }

                this.bot.logger.warn(this.bot.isMobile, 'LOGIN', 'Could not find way to bypass Get Code page')
                return true
            }

            case 'GET_A_CODE_2': {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Handling "Get a code" flow')
                await this.bot.browser.utils.ghostClick(page, this.selectors.primaryButton)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after primary button click')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Initiating code login handler')
                await this.codeLogin.handle(page, account)
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Code login handler completed successfully')
                return true
            }

            case 'SIGN_IN_ANOTHER_WAY_EMAIL': {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Selecting "Send a code to email"')

                const emailSelector = await Promise.race([
                    this.checkSelector(page, this.selectors.emailIcon).then(found =>
                        found ? this.selectors.emailIcon : null
                    ),
                    this.checkSelector(page, this.selectors.emailIconOld).then(found =>
                        found ? this.selectors.emailIconOld : null
                    )
                ])

                if (!emailSelector) {
                    this.bot.logger.warn(this.bot.isMobile, 'LOGIN', 'Email icon not found')
                    return false
                }

                this.bot.logger.info(
                    this.bot.isMobile,
                    'LOGIN',
                    `Using ${emailSelector === this.selectors.emailIcon ? 'new' : 'old'} email icon selector`
                )
                await this.bot.browser.utils.ghostClick(page, emailSelector)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after email icon click')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Initiating code login handler')
                await this.codeLogin.handle(page, account)
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Code login handler completed successfully')
                return true
            }

            case 'RECOVERY_EMAIL_INPUT': {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Recovery email input detected')
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout on recovery page')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Initiating recovery email handler')
                await this.recoveryLogin.handle(page, account?.recoveryEmail)
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Recovery email handler completed successfully')
                return true
            }

            case 'CHROMEWEBDATA_ERROR': {
                this.bot.logger.warn(this.bot.isMobile, 'LOGIN', 'chromewebdata error detected, attempting recovery')
                try {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', `Navigating to ${this.bot.config.baseURL}`)
                    await page
                        .goto(this.bot.config.baseURL, {
                            waitUntil: 'domcontentloaded',
                            timeout: 10000
                        })
                        .catch(() => {})
                    await this.bot.utils.wait(3000)
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Recovery navigation successful')
                    return true
                } catch {
                    this.bot.logger.warn(this.bot.isMobile, 'LOGIN', 'Fallback to login.live.com')
                    await page
                        .goto('https://login.live.com/', {
                            waitUntil: 'domcontentloaded',
                            timeout: 10000
                        })
                        .catch(() => {})
                    await this.bot.utils.wait(3000)
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Fallback navigation successful')
                    return true
                }
            }

            case '2FA_TOTP': {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'TOTP 2FA authentication required')
                await this.totp2FALogin.handle(page, account.totpSecret)
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'TOTP 2FA handler completed successfully')
                return true
            }

            case 'SIGN_IN_ANOTHER_WAY': {
                // 强制验证码模式：这里要选「邮箱验证码」而不是「密码」
                if (this.emailCodeOnly(account)) {
                    this.bot.logger.info(
                        this.bot.isMobile,
                        'LOGIN',
                        'FORCE-EMAIL-CODE: selecting email code option instead of password'
                    )
                    const picked =
                        (await this.bot.browser.utils.ghostClick(page, this.selectors.emailIcon)) ||
                        (await this.bot.browser.utils.ghostClick(page, this.selectors.emailIconOld))
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', `Email code option selected: ${picked}`)
                    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})
                    await this.bot.utils.wait(1500)
                    return true
                }
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Selecting "Use my password"')
                await this.bot.browser.utils.ghostClick(page, this.selectors.passwordIcon)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after password icon click')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Password option selected')
                return true
            }

            case 'KMSI_PROMPT': {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Accepting KMSI prompt')
                // 新版页面按钮不再是 #idSIButton9，逐级兜底
                const kmsiAccepted =
                    (await this.bot.browser.utils.ghostClick(page, this.selectors.primaryButton)) ||
                    (await this.bot.browser.utils.ghostClick(page, this.selectors.kmsiYesButton)) ||
                    (await this.bot.browser.utils.ghostClick(page, '#idSIButton9'))
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', `KMSI accepted: ${kmsiAccepted}`)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after KMSI acceptance')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'KMSI prompt accepted')
                return true
            }

            case 'PASSKEY_VIDEO':
            case 'PASSKEY_ERROR': {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Skipping Passkey prompt')
                await this.bot.browser.utils.ghostClick(page, this.selectors.secondaryButton)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after Passkey skip')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Passkey prompt skipped')
                return true
            }

            case 'LOGIN_PASSWORDLESS': {
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Handling passwordless authentication')
                await this.passwordlessLogin.handle(page)
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after passwordless auth')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Passwordless authentication completed successfully')
                return true
            }

            case 'OTP_CODE_ENTRY': {
                this.bot.logger.info(
                    this.bot.isMobile,
                    'LOGIN',
                    'OTP code entry page detected, attempting to find password option'
                )

                // My Fix: Click "Use your password" footer
                const footerLink = await page
                    .waitForSelector(this.selectors.viewFooter, { state: 'visible', timeout: 2000 })
                    .catch(() => null)

                if (footerLink) {
                    await this.bot.browser.utils.ghostClick(page, this.selectors.viewFooter)
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Footer link clicked')
                } else {
                    // PR 450 Fix: Click Back Button if footer not found
                    const backButton = await page
                        .waitForSelector(this.selectors.backButton, { state: 'visible', timeout: 2000 })
                        .catch(() => null)

                    if (backButton) {
                        await this.bot.browser.utils.ghostClick(page, this.selectors.backButton)
                        this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Back button clicked')
                    } else {
                        this.bot.logger.warn(this.bot.isMobile, 'LOGIN', 'No navigation option found on OTP page')
                    }
                }

                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {
                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN', 'Network idle timeout after OTP navigation')
                })
                this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Navigated back from OTP entry page')
                return true
            }

            case 'UNKNOWN': {
                const url = new URL(page.url())
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'LOGIN',
                    `Unknown state at ${url.hostname}${url.pathname}, waiting`
                )
                return true
            }

            default:
                this.bot.logger.debug(this.bot.isMobile, 'HANDLE-STATE', `Unhandled state: ${state}, continuing`)
                return true
        }
    }

    private async finalizeLogin(page: Page, email: string) {
        this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Finalizing login')

        await page.goto(this.bot.config.baseURL, { waitUntil: 'networkidle', timeout: 10000 }).catch(() => {})

        const loginRewardsSuccess = new URL(page.url()).hostname === 'rewards.bing.com'
        if (loginRewardsSuccess) {
            this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Logged into Microsoft Rewards successfully')
        } else {
            this.bot.logger.warn(this.bot.isMobile, 'LOGIN', 'Could not verify Rewards Dashboard, assuming login valid')
        }

        this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Starting Bing session verification')
        await this.withDeadline('Bing 会话校验', 120_000, () => this.verifyBingSession(page), undefined)

        this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Starting rewards session verification')
        await this.withDeadline('Rewards 会话校验', 120_000, () => this.getRewardsSession(page), undefined)

        const browser = page.context()
        const cookies = await browser.cookies()
        this.bot.logger.debug(this.bot.isMobile, 'LOGIN', `Retrieved ${cookies.length} cookies`)
        await saveSessionData(this.bot.config.sessionPath, cookies, email, this.bot.isMobile)

        this.bot.logger.info(this.bot.isMobile, 'LOGIN', 'Login completed, session saved')
    }

    /**
     * 给登录收尾阶段的子流程加硬上限。
     *
     * verifyBingSession / getRewardsSession 里有若干**没有超时**的 Playwright 调用
     * （page.title()、ghost-cursor 的 addInitScript / boundingBox / evaluate），
     * 一旦 CDP 调用不返回，整个串行任务就永远停在这里（2026-11-13 事故：账号
     * 2368652476 在这两步上挂了 5h27m，直到 systemd 10h 上限杀掉整个任务）。
     * 这两步只是「校验会话 / 取 token」，失败本来就有 warn 分支、不阻断主流程，
     * 所以超时就直接放行，让任务继续。
     */
    private async withDeadline<T>(label: string, ms: number, task: () => Promise<T>, fallback: T): Promise<T> {
        let handle: NodeJS.Timeout | undefined
        const timeout = new Promise<T>(resolve => {
            handle = setTimeout(() => {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'LOGIN-TIMEOUT',
                    `${label} 超过 ${Math.round(ms / 1000)}s 未返回，跳过继续（不再无限等待）`
                )
                resolve(fallback)
            }, ms)
        })
        // task() 若在超时之后才 reject，会变成 unhandled rejection（Node 24 会直接崩），
        // 所以这里统一 catch 掉，race 的永远是「不会 reject 的包装」。
        const guarded = task().catch(error => {
            this.bot.logger.warn(
                this.bot.isMobile,
                'LOGIN-TIMEOUT',
                `${label} 出错: ${error instanceof Error ? error.message : String(error)}`
            )
            return fallback
        })
        try {
            return await Promise.race([guarded, timeout])
        } finally {
            if (handle) clearTimeout(handle)
        }
    }

    async verifyBingSession(page: Page) {
        const url =
            'https://www.bing.com/fd/auth/signin?action=interactive&provider=windows_live_id&return_url=https%3A%2F%2Fwww.bing.com%2F'
        const loopMax = 5

        this.bot.logger.info(this.bot.isMobile, 'LOGIN-BING', 'Verifying Bing session')

        try {
            await page.goto(url, { waitUntil: 'networkidle', timeout: 10000 }).catch(() => {})

            for (let i = 0; i < loopMax; i++) {
                if (page.isClosed()) break

                this.bot.logger.debug(this.bot.isMobile, 'LOGIN-BING', `Verification loop ${i + 1}/${loopMax}`)

                const state = await this.detectCurrentState(page)
                if (state === 'PASSKEY_ERROR') {
                    this.bot.logger.info(this.bot.isMobile, 'LOGIN-BING', 'Dismissing Passkey error state')
                    await this.bot.browser.utils.ghostClick(page, this.selectors.secondaryButton)
                }

                const u = new URL(page.url())
                const atBingHome = u.hostname === 'www.bing.com' && u.pathname === '/'
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'LOGIN-BING',
                    `At Bing home: ${atBingHome} (${u.hostname}${u.pathname})`
                )

                if (atBingHome) {
                    await this.bot.browser.utils.tryDismissAllMessages(page).catch(() => {})

                    const signedIn = await page
                        .waitForSelector(this.selectors.bingProfile, { timeout: 3000 })
                        .then(() => true)
                        .catch(() => false)

                    this.bot.logger.debug(this.bot.isMobile, 'LOGIN-BING', `Profile element found: ${signedIn}`)

                    if (signedIn || this.bot.isMobile) {
                        this.bot.logger.info(this.bot.isMobile, 'LOGIN-BING', 'Bing session verified successfully')
                        return
                    }
                }

                await this.bot.utils.wait(1000)
            }

            this.bot.logger.warn(this.bot.isMobile, 'LOGIN-BING', 'Could not verify Bing session, continuing anyway')
        } catch (error) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'LOGIN-BING',
                `Verification error: ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    private async getRewardsSession(page: Page) {
        const loopMax = 5

        this.bot.logger.info(this.bot.isMobile, 'GET-REWARD-SESSION', 'Fetching request token')

        try {
            await page
                .goto(`${this.bot.config.baseURL}?_=${Date.now()}`, { waitUntil: 'networkidle', timeout: 10000 })
                .catch(() => {})

            for (let i = 0; i < loopMax; i++) {
                if (page.isClosed()) break

                this.bot.logger.debug(this.bot.isMobile, 'GET-REWARD-SESSION', `Token fetch loop ${i + 1}/${loopMax}`)

                const u = new URL(page.url())
                const atRewardHome = u.hostname === 'rewards.bing.com' && u.pathname === '/'

                if (atRewardHome) {
                    await this.bot.browser.utils.tryDismissAllMessages(page)

                    const html = await page.content()
                    const $ = await this.bot.browser.utils.loadInCheerio(html)

                    // Check which version of the dashboard is being used, disable requestToken req on new dash
                    const isModernDashboard = $('section#dailyset').length > 0 // Only on new UI and on dashboard/overview page

                    if (isModernDashboard) {
                        this.bot.rewardsVersion = 'modern'

                        this.bot.logger.warn(
                            this.bot.isMobile,
                            'GET-REWARD-SESSION',
                            'Modern Rewards dashboard detected. This script version may not fully support it.'
                        )

                        this.bot.logger.warn(
                            this.bot.isMobile,
                            'GET-REWARD-SESSION',
                            'RequestToken disabled for this session (expected behavior).'
                        )
                    }

                    const token =
                        $(this.selectors.requestToken).attr('value') ??
                        $(this.selectors.requestTokenMeta).attr('content') ??
                        null

                    if (token) {
                        this.bot.requestToken = token
                        this.bot.logger.info(
                            this.bot.isMobile,
                            'GET-REWARD-SESSION',
                            `Request token retrieved: ${token.substring(0, 10)}...`
                        )
                        return
                    }

                    this.bot.logger.debug(this.bot.isMobile, 'GET-REWARD-SESSION', 'Token not found on page')
                } else {
                    this.bot.logger.debug(
                        this.bot.isMobile,
                        'GET-REWARD-SESSION',
                        `Not at reward home: ${u.hostname}${u.pathname}`
                    )
                }

                await this.bot.utils.wait(1000)
            }

            this.bot.logger.warn(
                this.bot.isMobile,
                'GET-REWARD-SESSION',
                'No RequestVerificationToken found, some activities may not work'
            )
        } catch (error) {
            throw this.bot.logger.error(
                this.bot.isMobile,
                'GET-REWARD-SESSION',
                `Fatal error: ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    async getAppAccessToken(page: Page, email: string) {
        this.bot.logger.info(this.bot.isMobile, 'GET-APP-TOKEN', 'Requesting mobile access token')
        return await new MobileAccessLogin(this.bot, page).get(email)
    }
}
