import { ServiceUnavailableException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../../prisma/prisma.module";
import { EmailService } from "../email/email.service";
import { RedisService } from "../redis/redis.service";
import { HealthController } from "./health.controller";
import { HealthService } from "./health.service";

describe("Auth liveness and readiness", () => {
  const database = jest.fn();
  const ping = jest.fn();
  const healthCheck = jest.fn();
  let controller: HealthController;

  beforeEach(async () => {
    database.mockReset().mockResolvedValue([{ ok: 1 }]);
    ping.mockReset().mockResolvedValue("PONG");
    healthCheck.mockReset().mockResolvedValue({ status: "disabled" });
    const module = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        HealthService,
        { provide: PrismaService, useValue: { $queryRaw: database } },
        { provide: RedisService, useValue: { ping } },
        { provide: EmailService, useValue: { healthCheck } },
      ],
    }).compile();
    controller = module.get(HealthController);
  });

  it("keeps liveness local and supports deliberately disabled delivery", async () => {
    expect(controller.liveness()).toEqual({ status: "ok" });
    for (const probe of [database, ping, healthCheck])
      expect(probe).not.toHaveBeenCalled();
    await expect(controller.readiness()).resolves.toEqual({ status: "ready" });
    for (const probe of [database, ping, healthCheck])
      expect(probe).toHaveBeenCalledTimes(1);
  });

  it.each(["database", "redis", "email"])(
    "rejects a failed %s check and observes recovery on the next call",
    async (dependency) => {
      if (dependency === "database")
        database.mockRejectedValueOnce(new Error("offline"));
      if (dependency === "redis") ping.mockResolvedValueOnce("unavailable");
      if (dependency === "email")
        healthCheck.mockResolvedValueOnce({ status: "unhealthy" });
      await expect(controller.readiness()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(controller.liveness()).toEqual({ status: "ok" });
      await expect(controller.readiness()).resolves.toEqual({
        status: "ready",
      });
    },
  );
});
