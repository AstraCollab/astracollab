import axios, {
	type AxiosInstance,
	type AxiosRequestConfig,
	CanceledError,
} from "axios";
import { v4 as uuidv4 } from "uuid";
import type {
	FileToUpload,
	FileUploadProgress,
	SingleFileUploadOptions,
	UploadBatchConfig,
} from "../types";
import type {
	StartMultipartUploadPayload,
	StartMultipartUploadResponse,
	StartSingleUploadPayload,
	StartSingleUploadResponse,
	WorkerMessage,
} from "./types";
import {
	DEFAULT_CHUNK_SIZE_MB,
	MAX_CONCURRENT_CHUNKS,
	MAX_S3_CHUNKS,
	MIN_S3_PART_SIZE_MB,
	MULTIPART_THRESHOLD_BYTES,
	PROGRESS_UPDATE_INTERVAL,
	PROGRESS_UPDATE_THRESHOLD,
	WORKER_CLEANUP_INTERVAL,
} from "./types";

export class UploadService {
	private axiosInstance: AxiosInstance;
	private _currentUploadProgress: Map<string, FileUploadProgress>;
	private _abortControllers: Map<string, AbortController>;
	private _progressListeners: Set<
		(progressMap: Map<string, FileUploadProgress>) => void
	>;
	private _loggedMissingIds: Set<string>;
	private _sharedWorker: Worker | null = null;
	private _broadcastChannel: BroadcastChannel;
	private _lastProgressUpdate = 0;
	private _progressUpdateTimeout: NodeJS.Timeout | null = null;
	private _chunkQueue: Array<{
		chunk: Blob;
		presignedUrl: string;
		partNumber: number;
		fileName: string;
		fileId: string;
		resolve: (value: { etag: string; partNumber: number }) => void;
		reject: (reason: any) => void;
	}> = [];
	private _activeChunkUploads = 0;
	private _processingQueue = false;
	private _completedChunks: Map<string, Set<number>> = new Map();
	private _totalChunks: Map<string, number> = new Map();
	private _chunkSizes: Map<string, Map<number, number>> = new Map();
	private _multipartMeta: Map<
		string,
		{ uploadId: string; key: string; fileId: string }
	> = new Map();
	private _chunkEtags: Map<string, Map<number, string>> = new Map();

	constructor(baseURL: string, apiKey?: string) {
		this.axiosInstance = axios.create({
			baseURL,
			headers: {
				"Content-Type": "application/json",
				...(apiKey && { Authorization: `Bearer ${apiKey}` }),
			},
			timeout: 600000,
			maxRedirects: 5,
			maxContentLength: Number.POSITIVE_INFINITY,
			maxBodyLength: Number.POSITIVE_INFINITY,
		});
		this._currentUploadProgress = new Map<string, FileUploadProgress>();
		this._abortControllers = new Map<string, AbortController>();
		this._progressListeners = new Set();
		this._loggedMissingIds = new Set<string>();
		this._broadcastChannel = new BroadcastChannel("upload-channel");

		this._setupBroadcastChannel();
		this._startWorkerCleanup();
	}

	private _createSharedWorker(): Worker {
		if (this._sharedWorker) {
			return this._sharedWorker;
		}

		// Create worker from blob for portability
		const workerCode = `
            // Web Worker code for file uploads
            self.onmessage = function(e) {
                const { type, file, presignedUrl, fileId, chunk, partNumber } = e.data;
                
                if (type === 'upload-file') {
                    uploadFile(file, presignedUrl, fileId);
                } else if (type === 'upload-chunk') {
                    uploadChunk(chunk, presignedUrl, partNumber, fileId);
                }
            };

            async function uploadFile(file, presignedUrl, fileId) {
                try {
                    const xhr = new XMLHttpRequest();
                    xhr.open('PUT', presignedUrl);
                    xhr.setRequestHeader('Content-Type', file.type);
                    
                    xhr.upload.onprogress = function(e) {
                        if (e.lengthComputable) {
                            const progress = Math.round((e.loaded * 100) / e.total);
                            self.postMessage({
                                type: 'progress',
                                progress,
                                fileId,
                                uploadedBytes: e.loaded,
                                totalBytes: e.total
                            });
                        }
                    };
                    
                    xhr.onload = function() {
                        if (xhr.status === 200) {
                            self.postMessage({
                                type: 'status',
                                status: 'completed',
                                fileId
                            });
                        } else {
                            self.postMessage({
                                type: 'error',
                                error: 'Upload failed',
                                fileId
                            });
                        }
                    };
                    
                    xhr.onerror = function() {
                        self.postMessage({
                            type: 'error',
                            error: 'Network error',
                            fileId
                        });
                    };
                    
                    xhr.send(file);
                } catch (error) {
                    self.postMessage({
                        type: 'error',
                        error: error.message,
                        fileId
                    });
                }
            }

            async function uploadChunk(chunk, presignedUrl, partNumber, fileId) {
                try {
                    const xhr = new XMLHttpRequest();
                    xhr.open('PUT', presignedUrl);
                    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

                    xhr.onload = function() {
                        if (xhr.status === 200) {
                            const etag = xhr.getResponseHeader('ETag');
                            self.postMessage({
                                type: 'chunk-complete',
                                partNumber,
                                etag,
                                fileId
                            });
                        } else {
                            self.postMessage({
                                type: 'chunk-error',
                                partNumber,
                                error: 'Chunk upload failed',
                                fileId
                            });
                        }
                    };
                    
                    xhr.onerror = function() {
                        self.postMessage({
                            type: 'chunk-error',
                            partNumber,
                            error: 'Network error',
                            fileId
                        });
                    };
                    
                    xhr.send(chunk);
                } catch (error) {
                    self.postMessage({
                        type: 'chunk-error',
                        partNumber,
                        error: error.message,
                        fileId
                    });
                }
            }
        `;

		const blob = new Blob([workerCode], { type: "application/javascript" });
		this._sharedWorker = new Worker(URL.createObjectURL(blob));

		this._sharedWorker.onmessage = (event) => {
			this._processWorkerMessage(event.data);
		};

		return this._sharedWorker;
	}

	private _startWorkerCleanup(): void {
		setInterval(() => {
			for (const [fileId, progress] of this._currentUploadProgress.entries()) {
				if (
					progress.status === "completed" ||
					progress.status === "failed" ||
					progress.status === "canceled"
				) {
					setTimeout(() => {
						this._currentUploadProgress.delete(fileId);
					}, 5000);
				}
			}
		}, WORKER_CLEANUP_INTERVAL);
	}

	public addProgressListener(
		listener: (progressMap: Map<string, FileUploadProgress>) => void,
	) {
		this._progressListeners.add(listener);
	}

	public removeProgressListener(
		listener: (progressMap: Map<string, FileUploadProgress>) => void,
	) {
		this._progressListeners.delete(listener);
	}

	private _setupBroadcastChannel(): void {
		this._broadcastChannel.onmessage = (event) => {
			this._processWorkerMessage(event.data);
		};
	}

	private _processWorkerMessage(message: WorkerMessage): void {
		const {
			type,
			fileId,
			progress,
			status,
			error,
			partNumber,
			etag,
			uploadedBytes,
			totalBytes,
		} = message;

		if (!fileId) return;

		switch (type) {
			case "progress":
				this._handleProgressUpdate(
					fileId,
					progress || 0,
					uploadedBytes || 0,
					totalBytes || 0,
				);
				break;
			case "status":
				this._handleStatusUpdate(fileId, status || "unknown");
				break;
			case "error":
				this._handleError(fileId, error || "Unknown error");
				break;
			case "chunk-complete":
				this._handleChunkComplete(fileId, partNumber!, etag!);
				break;
			case "chunk-error":
				this._handleChunkError(
					fileId,
					partNumber!,
					error || "Chunk upload failed",
				);
				break;
		}
	}

	private _handleProgressUpdate(
		fileId: string,
		progress: number,
		uploadedBytes: number,
		totalBytes: number,
	): void {
		const currentProgress = this._currentUploadProgress.get(fileId);
		if (!currentProgress) return;

		const newProgress: FileUploadProgress = {
			...currentProgress,
			uploadedBytes,
			totalBytes,
			progressPercentage: progress,
			status: "uploading",
		};

		this._currentUploadProgress.set(fileId, newProgress);
		this._notifyProgressListeners();
	}

	private _handleStatusUpdate(fileId: string, status: string): void {
		const currentProgress = this._currentUploadProgress.get(fileId);
		if (!currentProgress) return;

		const newProgress: FileUploadProgress = {
			...currentProgress,
			status: status as FileUploadProgress["status"],
		};

		this._currentUploadProgress.set(fileId, newProgress);
		this._notifyProgressListeners();
	}

	private _handleError(fileId: string, error: string): void {
		const currentProgress = this._currentUploadProgress.get(fileId);
		if (!currentProgress) return;

		const newProgress: FileUploadProgress = {
			...currentProgress,
			status: "failed",
			error,
		};

		this._currentUploadProgress.set(fileId, newProgress);
		this._notifyProgressListeners();
	}

	private _handleChunkComplete(
		fileId: string,
		partNumber: number,
		etag: string,
	): void {
		const completedChunks = this._completedChunks.get(fileId) || new Set();
		completedChunks.add(partNumber);
		this._completedChunks.set(fileId, completedChunks);

		const chunkEtags = this._chunkEtags.get(fileId) || new Map();
		chunkEtags.set(partNumber, etag);
		this._chunkEtags.set(fileId, chunkEtags);

		const totalChunks = this._totalChunks.get(fileId) || 0;
		const current = this._currentUploadProgress.get(fileId);
		if (current && totalChunks > 0) {
			const progressPercentage = Math.round(
				(completedChunks.size / totalChunks) * 100,
			);
			this._currentUploadProgress.set(fileId, {
				...current,
				progressPercentage,
				uploadedBytes: Math.round(
					(current.totalBytes * progressPercentage) / 100,
				),
				status: "uploading",
			});
			this._notifyProgressListeners();
		}

		if (completedChunks.size === totalChunks) {
			this._completeMultipartUpload(fileId);
		}
	}

	private _handleChunkError(
		fileId: string,
		partNumber: number,
		error: string,
	): void {
		this._handleError(fileId, `Chunk ${partNumber} failed: ${error}`);
	}

	private async _completeMultipartUpload(fileId: string): Promise<void> {
		try {
			const progress = this._currentUploadProgress.get(fileId);
			if (!progress) return;

			const completedChunks = this._completedChunks.get(fileId);
			if (!completedChunks) return;

			const meta = this._multipartMeta.get(fileId);
			if (!meta) {
				throw new Error(`Missing multipart metadata for file ${fileId}`);
			}

			const chunkEtags = this._chunkEtags.get(fileId) || new Map();
			const parts = Array.from(completedChunks).map((partNumber) => ({
				partNumber,
				etag: chunkEtags.get(partNumber) || "",
			}));

			await this.axiosInstance.post("/api/v1/files/multipart-upload-complete", {
				uploadId: meta.uploadId,
				fileId: meta.fileId,
				key: meta.key,
				parts,
			});

			this._cleanupMultipartState(fileId);
			this._handleStatusUpdate(fileId, "completed");
		} catch (error) {
			this._handleError(
				fileId,
				error instanceof Error ? error.message : "Failed to complete upload",
			);
		}
	}

	private _cleanupMultipartState(fileId: string): void {
		this._multipartMeta.delete(fileId);
		this._chunkEtags.delete(fileId);
		this._completedChunks.delete(fileId);
		this._totalChunks.delete(fileId);
		this._chunkSizes.delete(fileId);
	}

	private _notifyProgressListeners(): void {
		const now = Date.now();
		if (now - this._lastProgressUpdate < PROGRESS_UPDATE_INTERVAL) {
			if (this._progressUpdateTimeout) {
				clearTimeout(this._progressUpdateTimeout);
			}
			this._progressUpdateTimeout = setTimeout(
				() => {
					this._notifyProgressListeners();
				},
				PROGRESS_UPDATE_INTERVAL - (now - this._lastProgressUpdate),
			);
			return;
		}

		this._lastProgressUpdate = now;
		const progressMap = new Map(this._currentUploadProgress);
		this._progressListeners.forEach((listener) => {
			try {
				listener(progressMap);
			} catch (error) {
				console.error("Error in progress listener:", error);
			}
		});
	}

	public async startMultipartUpload(
		payload: StartMultipartUploadPayload,
	): Promise<StartMultipartUploadResponse> {
		const response =
			await this.axiosInstance.post<StartMultipartUploadResponse>(
				"/api/v1/files/multipart-upload-start",
				payload,
			);

		const data = response.data;
		this._multipartMeta.set(data.fileId, {
			uploadId: data.uploadId,
			key: data.key,
			fileId: data.fileId,
		});

		return data;
	}

	public async uploadLargeFile(
		options: SingleFileUploadOptions,
	): Promise<string> {
		const { file, fileName, folderId, orgId } = options;
		const clientFileId = uuidv4();

		this.updateProgress(clientFileId, {
			fileId: clientFileId,
			fileName: fileName || file.name,
			totalBytes: file.size,
			uploadedBytes: 0,
			progressPercentage: 0,
			status: "uploading",
			error: undefined,
		});

		try {
			const chunkSize = DEFAULT_CHUNK_SIZE_MB * 1024 * 1024;
			const totalChunks = Math.ceil(file.size / chunkSize);

			const start = await this.startMultipartUpload({
				fileName: fileName || file.name,
				fileType: file.type,
				fileSize: file.size,
				totalChunks,
				folderId,
				orgId,
			});

			const fileId = start.fileId;
			const progressEntry = this._currentUploadProgress.get(clientFileId);
			if (progressEntry) {
				this._currentUploadProgress.delete(clientFileId);
				this._currentUploadProgress.set(fileId, {
					...progressEntry,
					fileId,
				});
			}

			this._totalChunks.set(fileId, totalChunks);
			this._completedChunks.set(fileId, new Set());
			this._chunkEtags.set(fileId, new Map());

			const worker = this._createSharedWorker();
			for (const { url, partNumber } of start.presignedUrls) {
				const offset = (partNumber - 1) * chunkSize;
				const chunk = file.slice(offset, offset + chunkSize);
				worker.postMessage({
					type: "upload-chunk",
					chunk,
					presignedUrl: url,
					partNumber,
					fileId,
				});
			}

			return fileId;
		} catch (error) {
			this._handleError(
				clientFileId,
				error instanceof Error ? error.message : "Upload failed",
			);
			throw error;
		}
	}

	public async uploadSingleFile(
		options: SingleFileUploadOptions,
	): Promise<string> {
		if (options.file.size > MULTIPART_THRESHOLD_BYTES) {
			return this.uploadLargeFile(options);
		}

		const { file, fileName, folderId, orgId, onProgress } = options;
		const clientFileId = uuidv4();

		this.updateProgress(clientFileId, {
			fileId: clientFileId,
			fileName: fileName || file.name,
			totalBytes: file.size,
			uploadedBytes: 0,
			progressPercentage: 0,
			status: "uploading",
			error: undefined,
		});

		try {
			const params = new URLSearchParams({
				fileName: fileName || file.name,
				fileType: file.type,
				fileSize: file.size.toString(),
			});
			if (folderId) params.append("folderId", folderId);
			if (orgId) params.append("orgId", orgId);

			const presignedUrlResponse =
				await this.axiosInstance.get<StartSingleUploadResponse>(
					`/api/v1/files/upload?${params.toString()}`,
				);

			const { presignedUrl, fileId: actualFileId } = presignedUrlResponse.data;

			if (clientFileId !== actualFileId) {
				const progressEntry = this._currentUploadProgress.get(clientFileId);
				if (progressEntry) {
					this._currentUploadProgress.delete(clientFileId);
					this._currentUploadProgress.set(actualFileId, {
						...progressEntry,
						fileId: actualFileId,
					});
				}
			}

			const worker = this._createSharedWorker();
			worker.postMessage({
				type: "upload-file",
				file: file,
				presignedUrl: presignedUrl,
				fileId: actualFileId,
			});

			return actualFileId;
		} catch (error) {
			this._handleError(
				clientFileId,
				error instanceof Error ? error.message : "Upload failed",
			);
			throw error;
		}
	}

	public async uploadMultipleFiles(config: UploadBatchConfig): Promise<void> {
		const { files, onError, onSuccess } = config;
		const results: { fileId: string; fileName: string }[] = [];
		const maxConcurrentFiles = Math.max(1, config.maxConcurrentFiles ?? 3);
		const retryAttempts = Math.max(0, config.retryAttempts ?? 2);
		let nextIndex = 0;

		const uploadNext = async (): Promise<void> => {
			while (nextIndex < files.length) {
				const fileToUpload = files[nextIndex++];
				let attempt = 0;

				while (true) {
					try {
						const fileId = await this.uploadSingleFile({
							file: fileToUpload.file,
							fileName: fileToUpload.name,
							folderId: config.folderId,
							orgId: config.orgId,
						});

						results.push({
							fileId,
							fileName: fileToUpload.name,
						});
						break;
					} catch (error) {
						if (attempt >= retryAttempts) {
							const errorMsg =
								error instanceof Error ? error.message : "Upload failed";
							onError?.(errorMsg, fileToUpload.id);
							break;
						}
						attempt++;
					}
				}
			}
		};

		const workers = Array.from(
			{ length: Math.min(maxConcurrentFiles, files.length) },
			() => uploadNext(),
		);
		await Promise.all(workers);

		if (results.length > 0) {
			onSuccess?.(results);
		}
	}

	public updateProgress(
		fileId: string,
		updates: Partial<FileUploadProgress>,
	): void {
		const current = this._currentUploadProgress.get(fileId);

		if (current) {
			const updatedProgress: FileUploadProgress = {
				...current,
				...updates,
			};
			this._currentUploadProgress.set(fileId, updatedProgress);
		} else {
			const newProgress: FileUploadProgress = {
				fileId: updates.fileId || fileId,
				fileName: updates.fileName || "Unknown",
				totalBytes: updates.totalBytes || 0,
				uploadedBytes: updates.uploadedBytes || 0,
				progressPercentage: updates.progressPercentage || 0,
				status: updates.status || "pending",
				error: updates.error,
			};
			this._currentUploadProgress.set(fileId, newProgress);
		}

		this._notifyProgressListeners();
	}

	public cancelUpload(fileId: string): void {
		const controller = this._abortControllers.get(fileId);
		if (controller) {
			controller.abort();
			this._abortControllers.delete(fileId);
		}

		this.updateProgress(fileId, {
			status: "canceled",
			error: "Upload canceled by user",
		});
	}

	public getProgress(fileId: string): FileUploadProgress | undefined {
		return this._currentUploadProgress.get(fileId);
	}

	public getAllProgress(): Map<string, FileUploadProgress> {
		return new Map(this._currentUploadProgress);
	}

	public clearProgress(fileId: string): void {
		this._currentUploadProgress.delete(fileId);
		this._notifyProgressListeners();
	}

	public clearAllProgress(): void {
		this._currentUploadProgress.clear();
		this._notifyProgressListeners();
	}
}
