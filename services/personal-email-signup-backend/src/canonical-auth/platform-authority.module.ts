import { Module } from "@nestjs/common";
import { PrismaModule } from "../../prisma/prisma.module";
import { ConfigModule } from "../config/config.module";
import { RedisModule } from "../redis/redis.module";
import { PlatformAuthorityController } from "./platform-authority.controller";
import { PlatformAuthorityCredentialVerifier } from "./platform-authority-credential-verifier";
import { PlatformAuthorityService } from "./platform-authority.service";

// Isolated CI6.4C-P1 authority composition. It is deliberately not imported
// by AppModule or CanonicalAuthModule, so this work adds no live HTTP route.
@Module({
  imports: [PrismaModule, ConfigModule, RedisModule],
  controllers: [PlatformAuthorityController],
  providers: [PlatformAuthorityService, PlatformAuthorityCredentialVerifier],
})
export class PlatformAuthorityModule {}
