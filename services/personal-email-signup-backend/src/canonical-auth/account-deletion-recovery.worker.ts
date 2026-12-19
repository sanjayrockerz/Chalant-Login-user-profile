import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { AccountDeletionService } from "./account-deletion.service";

const RECOVERY_POLL_INTERVAL_MS = 5_000;
const RECOVERY_BATCH_SIZE = 25;

/** Replays durable PREPARING deletion SOC operations after process/request loss. */
@Injectable()
export class AccountDeletionRecoveryWorker
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AccountDeletionRecoveryWorker.name);
  private timer?: NodeJS.Timeout;
  private stopping = false;
  private active?: Promise<void>;

  constructor(
    private readonly deletion: AccountDeletionService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (this.config.get("AUTH_ACCOUNT_DELETION_ENABLED") !== true) return;
    this.timer = setInterval(
      () => void this.recoverOnce(),
      RECOVERY_POLL_INTERVAL_MS,
    );
    this.timer.unref();
    void this.recoverOnce();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.active;
  }

  async recoverOnce(): Promise<void> {
    if (
      this.stopping ||
      this.active !== undefined ||
      this.config.get("AUTH_ACCOUNT_DELETION_ENABLED") !== true
    )
      return;
    this.active = this.runBatch();
    try {
      await this.active;
    } finally {
      this.active = undefined;
    }
  }

  private async runBatch(): Promise<void> {
    try {
      await this.deletion.recoverPendingDeletions(RECOVERY_BATCH_SIZE);
    } catch (error) {
      this.logger.warn(
        JSON.stringify({
          event: "account_deletion.recovery_poll_failed",
          errorName: error instanceof Error ? error.name : "UnknownError",
        }),
      );
    }
  }
}
