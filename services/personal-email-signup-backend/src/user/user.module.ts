import { Module } from "@nestjs/common";
import { ConfigModule } from "../config/config.module";
import { PrismaModule } from "../../prisma/prisma.module";
import { RedisModule } from "../redis/redis.module";
import { UserService } from "./user.service";
import { HashedPhoneBackfillJob } from "./jobs/hashed-phone-backfill.job";
import { SecurityModule } from "../security/security.module";

/**
 * User management module
 */
@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    RedisModule,
    SecurityModule,
    // Avoid circular dependency with AuthModule
    // forwardRef(() => AuthModule),
  ],
  // The separate Profile service owns setup, display and handle changes.
  controllers: [],
  providers: [UserService, HashedPhoneBackfillJob],
  exports: [UserService, HashedPhoneBackfillJob],
})
export class UserModule {}
