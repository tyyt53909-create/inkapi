import {
  isLoopbackBindHost,
  isProductionEnv,
  type AppConfig,
} from '../config.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

/**
 * Development / single-node default: print the mail to stdout instead of
 * sending it. Verification codes therefore appear only in the server log.
 */
export class ConsoleMailer implements Mailer {
  constructor(private readonly from: string) {}

  async send(message: MailMessage): Promise<void> {
    if ((process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production') {
      throw new Error(
        '生产环境禁止使用 MAIL_TRANSPORT=console 明文输出验证码，请配置 MAIL_TRANSPORT=smtp 与 SMTP_URL',
      );
    }
    console.log(
      `[mail:console] from=${this.from} to=${message.to} subject=${message.subject}\n${message.text}`,
    );
  }
}

export class DisabledProductionConsoleMailer implements Mailer {
  async send(_message: MailMessage): Promise<void> {
    throw new Error(
      '生产环境禁止使用 MAIL_TRANSPORT=console 明文输出验证码，请配置 MAIL_TRANSPORT=smtp 与 SMTP_URL',
    );
  }
}

interface SmtpTransporter {
  sendMail(message: Record<string, unknown>): Promise<unknown>;
}

export class SmtpMailer implements Mailer {
  private transporterPromise: Promise<SmtpTransporter> | null = null;

  constructor(
    private readonly smtpUrl: string,
    private readonly from: string,
  ) {}

  private getTransporter(): Promise<SmtpTransporter> {
    if (!this.transporterPromise) {
      this.transporterPromise = import('nodemailer').then((nodemailer) =>
        nodemailer.createTransport(this.smtpUrl),
      ) as unknown as Promise<SmtpTransporter>;
    }
    return this.transporterPromise;
  }

  async send(message: MailMessage): Promise<void> {
    const transporter = await this.getTransporter();
    await transporter.sendMail({
      from: this.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  }
}

export function createMailer(config: AppConfig): Mailer {
  if (config.mailTransport === 'smtp' && config.smtpUrl) {
    return new SmtpMailer(config.smtpUrl, config.mailFrom);
  }
  if (isProductionEnv(config)) {
    console.warn(
      '[mail][SECURITY] NODE_ENV=production 下禁止 MAIL_TRANSPORT=console 明文打印验证码，邮件发送已阻断；请配置 MAIL_TRANSPORT=smtp 与 SMTP_URL。',
    );
    return new DisabledProductionConsoleMailer();
  }
  if (!isLoopbackBindHost(config.host)) {
    console.warn(
      '[mail] 当前使用 console 邮件驱动，验证码会写入服务端日志；生产环境请配置 MAIL_TRANSPORT=smtp 与 SMTP_URL。',
    );
  }
  return new ConsoleMailer(config.mailFrom);
}
