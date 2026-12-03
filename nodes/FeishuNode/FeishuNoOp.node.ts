/* eslint-disable n8n-nodes-base/node-dirname-against-convention */
import { createHash } from 'crypto';
import {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	NodeConnectionTypes,
} from 'n8n-workflow';
import {
	BaseUrl,
	Credentials,
	FEISHU_REFRESH_ONLY_HEADER,
	FEISHU_REFRESH_ONLY_SENTINEL,
} from '../help/type/enums';

const DEFAULT_REFRESH_AHEAD_MS = 15 * 60 * 1000;
const DEFAULT_TOKEN_TTL_SECONDS = 7200;
const OAUTH_STATIC_DATA_KEY = 'feishuOauthTokenExpiry';

interface IOAuthTokenCacheEntry {
	tokenFingerprint: string;
	expiresAt: number;
}

/** 进程内 OAuth2 过期时间缓存（兼容编辑器手动测试执行与跨工作流复用） */
const oauthExpiryMemoryCache = new Map<string, IOAuthTokenCacheEntry>();

/** 进程内并发去重锁，避免同一凭证并发触发多次刷新（尤其是飞书一次性 refresh_token） */
const inFlightRefreshes = new Map<string, Promise<void>>();

function hashToken(token: string): string {
	return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

function getErrorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
}

function isSentinelError(error: unknown): boolean {
	if (!error) return false;
	if (error instanceof Error && error.message.includes(FEISHU_REFRESH_ONLY_SENTINEL)) {
		return true;
	}
	if (typeof error === 'object') {
		const errObj = error as IDataObject;
		if (typeof errObj.message === 'string' && errObj.message.includes(FEISHU_REFRESH_ONLY_SENTINEL)) {
			return true;
		}
		if (errObj.cause && isSentinelError(errObj.cause)) {
			return true;
		}
	}
	return false;
}

function getCredentialCacheKey(context: IExecuteFunctions, authenticationMethod: string): string {
	const credentialId = context.getNode().credentials?.[authenticationMethod]?.id;
	return credentialId ? `${authenticationMethod}:${credentialId}` : authenticationMethod;
}

async function runWithDedupLock(lockKey: string, task: () => Promise<void>): Promise<void> {
	const existing = inFlightRefreshes.get(lockKey);
	if (existing) {
		return existing;
	}

	const promise = task().finally(() => {
		inFlightRefreshes.delete(lockKey);
	});
	inFlightRefreshes.set(lockKey, promise);
	return promise;
}

function getOAuthCachedExpiresAt(
	context: IExecuteFunctions,
	cacheKey: string,
	accessToken: string,
): number {
	if (!accessToken) return 0;

	const fingerprint = hashToken(accessToken);
	let bestExpiresAt = 0;

	const memEntry = oauthExpiryMemoryCache.get(cacheKey);
	if (memEntry && memEntry.tokenFingerprint === fingerprint && memEntry.expiresAt > bestExpiresAt) {
		bestExpiresAt = memEntry.expiresAt;
	}

	try {
		const staticData = context.getWorkflowStaticData('global');
		const store = staticData[OAUTH_STATIC_DATA_KEY] as
			| Record<string, IOAuthTokenCacheEntry>
			| undefined;
		const staticEntry = store?.[cacheKey];
		if (
			staticEntry &&
			staticEntry.tokenFingerprint === fingerprint &&
			staticEntry.expiresAt > bestExpiresAt
		) {
			bestExpiresAt = staticEntry.expiresAt;
		}
	} catch {
		// 部分执行上下文可能不支持 staticData，回退到内存缓存
	}

	return bestExpiresAt;
}

function setOAuthCachedExpiresAt(
	context: IExecuteFunctions,
	cacheKey: string,
	accessToken: string,
	expiresAt: number,
): void {
	if (!accessToken) return;

	const entry: IOAuthTokenCacheEntry = {
		tokenFingerprint: hashToken(accessToken),
		expiresAt,
	};

	oauthExpiryMemoryCache.set(cacheKey, entry);

	try {
		const staticData = context.getWorkflowStaticData('global');
		if (!staticData[OAUTH_STATIC_DATA_KEY] || typeof staticData[OAUTH_STATIC_DATA_KEY] !== 'object') {
			staticData[OAUTH_STATIC_DATA_KEY] = {};
		}
		(staticData[OAUTH_STATIC_DATA_KEY] as Record<string, IOAuthTokenCacheEntry>)[cacheKey] = entry;
	} catch {
		// 忽略不支持持久化 staticData 的场景
	}
}

function isTenantTokenFresh(credentials: IDataObject): boolean {
	const accessToken = typeof credentials.accessToken === 'string' ? credentials.accessToken : '';
	const expiresAt = Number(credentials.accessTokenExpiresAt) || 0;
	return Boolean(accessToken) && expiresAt > 0 && Date.now() < expiresAt - DEFAULT_REFRESH_AHEAD_MS;
}

async function ensureTenantCredentialFresh(context: IExecuteFunctions): Promise<void> {
	const credentials = await context.getCredentials(Credentials.FeishuCredentialsApi);
	if (isTenantTokenFresh(credentials)) {
		return;
	}

	const lockKey = getCredentialCacheKey(context, Credentials.FeishuCredentialsApi);
	await runWithDedupLock(lockKey, async () => {
		const latestCredentials = await context.getCredentials(Credentials.FeishuCredentialsApi);
		if (isTenantTokenFresh(latestCredentials)) {
			return;
		}

		const additionalCredentialOptions = {
			credentialsDecrypted: {
				id: Credentials.Id,
				name: Credentials.FeishuCredentialsApi,
				type: Credentials.Type,
				data: {
					...latestCredentials,
					accessToken: '',
					accessTokenExpiresAt: 0,
				},
			},
		};

		const baseURL = (latestCredentials.baseURL as string) || BaseUrl.China;

		try {
			await context.helpers.httpRequestWithAuthentication.call(
				context,
				Credentials.FeishuCredentialsApi,
				{
					method: 'GET',
					url: `${baseURL}/`,
					headers: {
						[FEISHU_REFRESH_ONLY_HEADER]: 'true',
					},
				},
				additionalCredentialOptions,
			);
		} catch (error) {
			if (isSentinelError(error)) {
				return;
			}
			throw error;
		}
	});
}

async function ensureOAuth2CredentialFresh(context: IExecuteFunctions): Promise<void> {
	const cacheKey = getCredentialCacheKey(context, Credentials.FeishuOauth2Api);
	const credentials = await context.getCredentials(Credentials.FeishuOauth2Api);
	const oauthTokenData = credentials.oauthTokenData as IDataObject | undefined;
	const currentAccessToken =
		typeof oauthTokenData?.access_token === 'string' ? oauthTokenData.access_token : '';

	if (currentAccessToken) {
		const cachedExpiresAt = getOAuthCachedExpiresAt(context, cacheKey, currentAccessToken);
		if (cachedExpiresAt > 0 && Date.now() < cachedExpiresAt - DEFAULT_REFRESH_AHEAD_MS) {
			return;
		}
	}

	await runWithDedupLock(cacheKey, async () => {
		const latestCredentials = await context.getCredentials(Credentials.FeishuOauth2Api);
		const latestTokenData = latestCredentials.oauthTokenData as IDataObject | undefined;
		const latestAccessToken =
			typeof latestTokenData?.access_token === 'string' ? latestTokenData.access_token : '';

		if (latestAccessToken) {
			const cachedExpiresAt = getOAuthCachedExpiresAt(context, cacheKey, latestAccessToken);
			if (cachedExpiresAt > 0 && Date.now() < cachedExpiresAt - DEFAULT_REFRESH_AHEAD_MS) {
				return;
			}
		}

		await context.helpers.refreshOAuth2Token.call(context, Credentials.FeishuOauth2Api);

		const refreshedCredentials = await context.getCredentials(Credentials.FeishuOauth2Api);
		const refreshedTokenData = refreshedCredentials.oauthTokenData as IDataObject | undefined;
		const newAccessToken =
			typeof refreshedTokenData?.access_token === 'string' ? refreshedTokenData.access_token : '';
		const expiresInSeconds =
			Number(refreshedTokenData?.expires_in) > 0
				? Number(refreshedTokenData?.expires_in)
				: DEFAULT_TOKEN_TTL_SECONDS;

		setOAuthCachedExpiresAt(
			context,
			cacheKey,
			newAccessToken,
			Date.now() + expiresInSeconds * 1000,
		);
	});
}

export class FeishuNoOp implements INodeType {
	description: INodeTypeDescription = {
		displayName: '飞书凭证刷新 (NoOp)',
		name: 'feishuNoOp',
		icon: 'file:icon.svg',
		group: ['organization'],
		version: 1,
		usableAsTool: undefined,
		subtitle:
			'={{$parameter["authentication"] === "feishuNodeOauth2Api" ? "用户级别凭证" : "应用级别凭证"}}',
		description: '原样透传数据，并按 2 小时周期自动检查与刷新飞书内置凭证，便于 HTTP Request 节点复用',
		defaults: {
			name: '飞书凭证刷新 (NoOp)',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: Credentials.FeishuCredentialsApi,
				displayName: '应用级别凭证',
				required: true,
				displayOptions: {
					show: {
						authentication: [Credentials.FeishuCredentialsApi],
					},
				},
			},
			{
				name: Credentials.FeishuOauth2Api,
				displayName: '用户级别凭证',
				required: true,
				displayOptions: {
					show: {
						authentication: [Credentials.FeishuOauth2Api],
					},
				},
			},
		],
		properties: [
			{
				displayName:
					'串联在内置 HTTP Request 节点前，按 2 小时周期按需自动换新飞书凭证并原样透传数据（临近过期才刷新，不调用任何业务接口）。',
				name: 'feishuNoOpNotice',
				type: 'notice',
				default: '',
			},
			{
				displayName: '凭证类型',
				name: 'authentication',
				type: 'options',
				options: [
					{
						name: '应用级别凭证',
						value: Credentials.FeishuCredentialsApi,
					},
					{
						name: '用户级别凭证',
						value: Credentials.FeishuOauth2Api,
					},
				],
				default: Credentials.FeishuCredentialsApi,
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const authenticationMethod = this.getNodeParameter(
			'authentication',
			0,
			Credentials.FeishuCredentialsApi,
		) as string;

		try {
			if (authenticationMethod === Credentials.FeishuOauth2Api) {
				await ensureOAuth2CredentialFresh(this);
			} else {
				await ensureTenantCredentialFresh(this);
			}
		} catch (error) {
			if (this.continueOnFail()) {
				const errorMessage = getErrorMessage(error);
				const count = Math.max(items.length, 1);
				const errorItems: INodeExecutionData[] = [];
				for (let i = 0; i < count; i++) {
					errorItems.push(
						...this.helpers.constructExecutionMetaData(
							this.helpers.returnJsonArray({ error: errorMessage }),
							{ itemData: { item: i } },
						),
					);
				}
				return [errorItems];
			}
			throw error;
		}

		// 参考内置 NoOp 节点：严格原样透传所有上游数据（json + binary）
		return [items];
	}
}
