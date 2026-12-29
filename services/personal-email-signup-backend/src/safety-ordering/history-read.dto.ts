import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsBoolean,
  IsOptional,
  IsUUID,
  Matches,
  ValidateNested,
} from "class-validator";

class HistoryRoomBinding {
  @IsUUID()
  roomId!: string;

  @IsUUID()
  counterpartSubject!: string;

  @IsDateString({ strict: true })
  deadlineAt!: string;
}

class HistoryReservationBinding {
  @IsUUID()
  operationId!: string;

  @IsUUID()
  requesterSubject!: string;

  @IsUUID()
  sessionId!: string;

  @Matches(/^[a-f0-9]{64}$/)
  pageHash!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => HistoryRoomBinding)
  rooms!: HistoryRoomBinding[];
}

export class HistoryReadReservationDto extends HistoryReservationBinding {
  @IsIn(["list", "detail", "messages"])
  scope!: "list" | "detail" | "messages";
}

export class HistoryIdentityReservationDto extends HistoryReservationBinding {
  @IsIn(["identity"])
  scope!: "identity";

  @IsOptional()
  @IsBoolean()
  display?: boolean;
}

export class ArmHistoryReadDto {
  @Matches(/^[a-f0-9]{64}$/)
  bindingHash!: string;
}
