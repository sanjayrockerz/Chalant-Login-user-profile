import {
  Controller,
  Get,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { HealthService, HealthStatus } from "./health.service";

/**
 * Health monitoring controller
 */
@Controller("health")
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(private readonly healthService: HealthService) {
    this.logger.log("HealthController initialized");
  }

  /**
   * Basic health check endpoint
   */
  @Get()
  async health(): Promise<HealthStatus> {
    this.logger.debug("Health check endpoint called");
    return this.healthService.getHealthStatus();
  }

  /**
   * Liveness probe for Kubernetes
   */
  @Get("live")
  liveness(): { status: string } {
    this.logger.debug("Liveness probe called");

    return { status: "ok" };
  }

  /**
   * Readiness probe for Kubernetes
   */
  @Get("ready")
  async readiness(): Promise<{ status: string }> {
    this.logger.debug("Readiness probe called");

    const healthStatus = await this.healthService.getHealthStatus();

    if (healthStatus.status !== "ok") {
      throw new ServiceUnavailableException(healthStatus);
    }
    return { status: "ready" };
  }
}
