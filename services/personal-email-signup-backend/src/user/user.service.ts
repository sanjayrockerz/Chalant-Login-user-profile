import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.module";
import { RedisService } from "../redis/redis.service";

export interface LocalUser {
  id: string;
  email: string;
  password: string;
  isVerified: boolean;
  verificationToken?: string | null;
  // Optional policy acceptance fields
  termsVersion?: string | null;
  termsAcceptedAt?: Date | null;
  phone?: string | null;
  phoneVerifiedAt?: Date | null;
  hashedPhone?: string | null;
  // Optional identity fields
  declaredAge?: number | null;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class UserService implements OnModuleInit, OnModuleDestroy {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}
  onModuleDestroy() {
    // PrismaService owns the shared client lifecycle for the application.
  }

  async onModuleInit() {
    console.log("Initializing Prisma Client...");
    await this.prisma.$connect();
    console.log("Prisma Client Initialized");
  }

  async close() {
    if (this.prisma) {
      await this.prisma.$disconnect(); // Properly disconnect Prisma
    }
  }

  async findByEmail(email: string): Promise<LocalUser | null> {
    try {
      const user = await this.prisma.user.findUnique({ where: { email } });
      return user ? this.mapPrismaUserToLocalUser(user) : null;
    } catch (error) {
      console.error("Error finding user by email:", error);
      throw new Error("Database error while finding user by email");
    }
  }

  async findByVerificationToken(token: string): Promise<LocalUser | null> {
    const userId = await this.redisService.get<string>(
      `legacy:email-verification:${token}`,
    );
    return userId ? this.findById(userId) : null;
  }

  async createUser(userData: Partial<LocalUser>): Promise<LocalUser> {
    try {
      const createdUser = await this.prisma.user.create({
        data: {
          email: userData.email as string,
          password: userData.password as string,
          declaredAge: userData.declaredAge || null,
        },
      });
      return this.mapPrismaUserToLocalUser(createdUser);
    } catch (error) {
      console.error("Error creating user:", error);
      throw new Error("Database error while creating user");
    }
  }

  async updateUser(
    id: string,
    updatedData: Pick<LocalUser, "isVerified">,
  ): Promise<LocalUser> {
    try {
      const updatedUser = await this.prisma.user.update({
        where: { id },
        data: { isVerified: updatedData.isVerified },
      });
      return this.mapPrismaUserToLocalUser(updatedUser);
    } catch (error) {
      console.error("Error updating user:", error);
      throw new Error("Database error while updating user");
    }
  }

  async saveVerificationToken(userId: string, token: string): Promise<void> {
    await this.redisService.set(`legacy:email-verification:${token}`, userId, {
      ttl: 24 * 60 * 60,
    });
  }

  async markVerified(userId: string): Promise<LocalUser> {
    try {
      const updatedUser = await this.prisma.user.update({
        where: { id: userId },
        data: {
          isVerified: true,
          updatedAt: new Date(),
        },
      });

      console.log("User marked as verified:", userId);
      return this.mapPrismaUserToLocalUser(updatedUser);
    } catch (error) {
      console.error("Error marking user as verified:", error);
      throw new Error("Database error while marking user as verified");
    }
  }

  async findById(id: string): Promise<LocalUser | null> {
    try {
      const user = await this.prisma.user.findUnique({ where: { id } });
      return user ? this.mapPrismaUserToLocalUser(user) : null;
    } catch (error) {
      console.error("Error finding user by ID:", error);
      throw new Error("Database error while finding user by ID");
    }
  }

  async updatePassword(userId: string, newPassword: string): Promise<void> {
    try {
      await this.prisma.user.update({
        where: { id: userId },
        data: { password: newPassword },
      });
    } catch (error) {
      console.error("Error updating user password:", error);
      throw new Error("Database error while updating password");
    }
  }

  deleteUser(userId: string): Promise<void> {
    void userId;
    return Promise.reject(
      new ServiceUnavailableException(
        "Legacy account deletion is disabled until canonical deletion policy and retention are approved",
      ),
    );
  }

  private mapPrismaUserToLocalUser(user: any): LocalUser {
    return {
      id: user.id,
      email: user.email,
      password: user.password,
      isVerified: user.isVerified,
      termsVersion: user.termsVersion || null,
      termsAcceptedAt: user.termsAcceptedAt || null,
      phone: (user as any).phone || null,
      phoneVerifiedAt: (user as any).phoneVerifiedAt || null,
      hashedPhone: (user as any).hashedPhone || null,
      declaredAge: user.declaredAge || null,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }
}
