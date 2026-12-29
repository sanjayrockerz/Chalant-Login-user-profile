// filepath: src/auth/dto/create-user.dto.ts
import {
  IsEmail,
  IsNotEmpty,
  MinLength,
  IsOptional,
  IsString,
} from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  NormalizedDeclaredAge,
  NormalizedPhoneNumber,
} from "../../validation/decorators";

export class CreateUserDto {
  @ApiProperty({
    description: "Valid email address for the user",
    example: "john.doe@example.com",
    format: "email",
    type: "string",
  })
  @IsEmail()
  email: string;

  @ApiProperty({
    description: "Password for the user account",
    example: "securePassword123",
    minLength: 6,
    type: "string",
  })
  @IsNotEmpty()
  @MinLength(6)
  password: string;

  @ApiPropertyOptional({
    description:
      "Optional phone number. The service normalizes it to E.164 format before persistence.",
    example: "+14155552671",
    type: "string",
  })
  @NormalizedPhoneNumber()
  phone_number?: string;

  @ApiProperty({
    description:
      "Declared age of the user (integer). Used for deterministic underage rejection; must be >= MIN_DECLARED_AGE",
    example: 18,
    required: false,
    type: "number",
  })
  @IsOptional()
  @NormalizedDeclaredAge({ optional: true, min: 0, max: 120 })
  declared_age?: number;

  @ApiProperty({
    description:
      "Terms and policies version accepted by user during registration.",
    example: "v2025-10-07-1",
    required: false,
    type: "string",
  })
  @IsOptional()
  @IsString()
  terms_version?: string;
}
