import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ExportPatrolHistoryDto } from './dto/export-patrol-history.dto.js';
import { PatrolHistoryExportService } from './patrol-history-export.service.js';

export type ExportJobStatus = 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';

type ExportJob = {
  id: string;
  userId: string;
  status: ExportJobStatus;
  stage: string;
  processedPhotos: number;
  totalPhotos: number;
  totalPatrols: number;
  filePath: string;
  fileName: string;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
};

export type ExportJobResponse = {
  id: string;
  status: ExportJobStatus;
  stage: string;
  processedPhotos: number;
  totalPhotos: number;
  totalPatrols: number;
  error: string | null;
};

@Injectable()
export class PatrolHistoryExportJobService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PatrolHistoryExportJobService.name);

  private readonly jobs = new Map<string, ExportJob>();
  private readonly directory = join(tmpdir(), 'pamarea-exports');
  private readonly maxConcurrentJobs = 2;
  private readonly retentionMs = 60 * 60 * 1000;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(private readonly exportService: PatrolHistoryExportService) {}

  onModuleInit() {
    this.cleanupTimer = setInterval(
      () => {
        void this.cleanup();
      },
      10 * 60 * 1000,
    );

    this.cleanupTimer.unref();
  }

  onModuleDestroy() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
  }

  start(userId: string, dto: ExportPatrolHistoryDto): ExportJobResponse {
    const activeJobs = [...this.jobs.values()].filter((job) =>
      this.isActive(job),
    );

    if (activeJobs.some((job) => job.userId === userId)) {
      throw new BadRequestException(
        'Anda masih memiliki export yang sedang diproses. Tunggu hingga selesai.',
      );
    }

    if (activeJobs.length >= this.maxConcurrentJobs) {
      throw new BadRequestException(
        'Server sedang memproses export lain. Coba lagi beberapa menit lagi.',
      );
    }

    const id = randomUUID();

    const dateKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Makassar',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const job: ExportJob = {
      id,
      userId,
      status: 'PENDING',
      stage: 'Menunggu antrean',
      processedPhotos: 0,
      totalPhotos: 0,
      totalPatrols: 0,
      filePath: join(this.directory, `${id}.zip`),
      fileName: `Laporan-Patroli-${dateKey}.zip`,
      error: null,
      createdAt: Date.now(),
      finishedAt: null,
    };

    this.jobs.set(id, job);

    void this.run(job, dto);

    return this.toResponse(job);
  }

  getStatus(jobId: string, userId: string): ExportJobResponse {
    return this.toResponse(this.getOwnedJob(jobId, userId));
  }

  getDownload(jobId: string, userId: string) {
    const job = this.getOwnedJob(jobId, userId);

    if (job.status !== 'DONE') {
      throw new BadRequestException('Export belum selesai');
    }

    return {
      filePath: job.filePath,
      fileName: job.fileName,
    };
  }

  private getOwnedJob(jobId: string, userId: string): ExportJob {
    const job = this.jobs.get(jobId);

    if (!job || job.userId !== userId) {
      throw new NotFoundException(
        'Export tidak ditemukan atau sudah kedaluwarsa',
      );
    }

    return job;
  }

  private isActive(job: ExportJob) {
    return job.status === 'PENDING' || job.status === 'PROCESSING';
  }

  private toResponse(job: ExportJob): ExportJobResponse {
    return {
      id: job.id,
      status: job.status,
      stage: job.stage,
      processedPhotos: job.processedPhotos,
      totalPhotos: job.totalPhotos,
      totalPatrols: job.totalPatrols,
      error: job.error,
    };
  }

  private async run(job: ExportJob, dto: ExportPatrolHistoryDto) {
    job.status = 'PROCESSING';
    job.stage = 'Mengambil data patroli';

    try {
      await mkdir(this.directory, { recursive: true });

      await this.exportService.exportToFile(dto, job.filePath, (progress) => {
        job.stage = progress.stage;
        job.processedPhotos = progress.processedPhotos;
        job.totalPhotos = progress.totalPhotos;
        job.totalPatrols = progress.totalPatrols;
      });

      job.status = 'DONE';
      job.stage = 'Selesai';
    } catch (error) {
      job.status = 'FAILED';
      job.stage = 'Gagal';
      job.error =
        error instanceof BadRequestException
          ? error.message
          : 'Terjadi kesalahan saat membuat laporan';

      this.logger.error(
        `Export ${job.id} gagal`,
        error instanceof Error ? error.stack : String(error),
      );

      await rm(job.filePath, { force: true });
    } finally {
      job.finishedAt = Date.now();
    }
  }

  private async cleanup() {
    const now = Date.now();

    for (const [id, job] of this.jobs) {
      if (job.finishedAt && now - job.finishedAt > this.retentionMs) {
        await rm(job.filePath, { force: true });
        this.jobs.delete(id);
      }
    }
  }
}
