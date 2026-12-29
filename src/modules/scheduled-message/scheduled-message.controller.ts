import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequireRole } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { CreateCustomDateSchedulesDto, CreateScheduledMessageDto, ScheduledMessageResponseDto } from './dto';
import { ScheduledMessageService } from './scheduled-message.service';
import { ScheduledMessage } from './entities/scheduled-message.entity';

@ApiTags('scheduled-messages')
@Controller('sessions/:sessionId/scheduled-messages')
@RequireRole(ApiKeyRole.OPERATOR)
export class ScheduledMessageController {
  constructor(private readonly service: ScheduledMessageService) {}

  @Post()
  @ApiOperation({ summary: 'Schedule a message campaign for a saved custom group' })
  @ApiParam({ name: 'sessionId', description: 'Session ID' })
  @ApiResponse({ status: 201, type: ScheduledMessageResponseDto })
  async create(
    @Param('sessionId') sessionId: string,
    @Body() dto: CreateScheduledMessageDto,
  ): Promise<ScheduledMessage> {
    return this.service.create(sessionId, dto);
  }

  @Post('custom-dates')
  @ApiOperation({ summary: 'Schedule a message on selected dates at one local time' })
  @ApiResponse({ status: 201, type: [ScheduledMessageResponseDto] })
  async createCustomDates(
    @Param('sessionId') sessionId: string,
    @Body() dto: CreateCustomDateSchedulesDto,
  ): Promise<ScheduledMessage[]> {
    return this.service.createCustomDates(sessionId, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List scheduled message campaigns for a session' })
  async findBySession(@Param('sessionId') sessionId: string): Promise<ScheduledMessage[]> {
    return this.service.findBySession(sessionId);
  }

  @Get(':id')
  async findOne(@Param('sessionId') sessionId: string, @Param('id') id: string): Promise<ScheduledMessage> {
    return this.service.findOne(sessionId, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Edit a pending scheduled campaign' })
  @ApiResponse({ status: 200, type: ScheduledMessageResponseDto })
  async edit(@Param('sessionId') sessionId: string, @Param('id') id: string, @Body() dto: CreateScheduledMessageDto) {
    return this.service.edit(sessionId, id, dto);
  }

  @Delete(':id/record')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Remove a schedule that is not processing from the list' })
  @ApiResponse({ status: 204, description: 'Schedule removed' })
  async remove(@Param('sessionId') sessionId: string, @Param('id') id: string): Promise<void> {
    await this.service.remove(sessionId, id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Cancel a pending or processing scheduled campaign' })
  async cancel(@Param('sessionId') sessionId: string, @Param('id') id: string): Promise<ScheduledMessage> {
    return this.service.cancel(sessionId, id);
  }
}
