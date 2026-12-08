/**
 * LDAP Token Retriever Custom Resource Construct
 * 
 * This construct creates a Lambda function that automatically retrieves
 * the LDAP outpost token from Authentik and stores it in AWS Secrets Manager.
 * This is necessary because the LDAP outpost needs the token to connect to Authentik,
 * but the token can only be retrieved after Authentik is fully running.
 */
import { Construct } from 'constructs';
import {
  aws_lambda as lambda,
  aws_iam as iam,
  aws_logs as logs,
  aws_secretsmanager as secretsmanager,
  aws_kms as kms,
  aws_ecs as ecs,
  CustomResource,
  Duration,
  RemovalPolicy,
  Stack,
  Fn
} from 'aws-cdk-lib';
import type { ContextEnvironmentConfig } from '../stack-config';
import type { InfrastructureConfig, DeploymentConfig, TokenConfig, AuthentikApplicationConfig } from '../construct-configs';

/**
 * Properties for the LDAP Token Retriever construct
 */
export interface LdapTokenRetrieverProps {
  /**
   * Environment name (e.g. 'prod', 'dev', etc.)
   */
  environment: 'prod' | 'dev-test';

  /**
   * Environment configuration
   */
  contextConfig: ContextEnvironmentConfig;

  /**
   * Infrastructure configuration (KMS key)
   */
  infrastructure: InfrastructureConfig;

  /**
   * Deployment configuration (Git SHA)
   */
  deployment: DeploymentConfig;

  /**
   * Token configuration (secrets, services, outpost name)
   */
  token: TokenConfig;

  /**
   * Application configuration (Authentik host)
   */
  application: AuthentikApplicationConfig;
}

/**
 * LDAP Token Retriever construct
 */
export class LdapTokenRetriever extends Construct {
  /**
   * The Lambda function that retrieves LDAP tokens
   */
  public readonly lambdaFunction: lambda.Function;

  /**
   * The custom resource that triggers the Lambda
   */
  public readonly customResource: CustomResource;

  constructor(scope: Construct, id: string, props: LdapTokenRetrieverProps) {
    super(scope, id);

    // Derive environment-specific values from context (matches reference pattern)
    const isHighAvailability = props.environment === 'prod';
    const removalPolicy = props.contextConfig.general.removalPolicy === 'RETAIN' ? 
      RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const logRetention = isHighAvailability ? 
      logs.RetentionDays.ONE_MONTH : 
      logs.RetentionDays.ONE_WEEK;

    // Create CloudWatch log group for the Lambda function
    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      retention: logRetention,
      removalPolicy: removalPolicy
    });

    // Create IAM role for the Lambda function
    const lambdaRole = new iam.Role(this, 'LambdaRole', {
      roleName: `TAK-${props.contextConfig.stackName}-AuthInfra-update-ldap-token-lambda-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')
      ],
      inlinePolicies: {
        SecretsManagerAccess: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                'secretsmanager:UpdateSecret',
                'secretsmanager:PutSecretValue',
                'secretsmanager:GetSecretValue'
              ],
              resources: [
                props.token.adminTokenSecret.secretArn,
                props.token.ldapTokenSecret.secretArn,
                // Legacy secret patterns for backward compatibility
                `arn:aws:secretsmanager:${Stack.of(this).region}:${Stack.of(this).account}:secret:coe-auth-*`,
                `arn:aws:secretsmanager:${Stack.of(this).region}:${Stack.of(this).account}:secret:${props.environment}/authentik-admin-token*`,
                `arn:aws:secretsmanager:${Stack.of(this).region}:${Stack.of(this).account}:secret:${props.environment}/authentik-ldap-token*`
              ]
            }),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                'kms:Encrypt',
                'kms:Decrypt',
                'kms:ReEncryptFrom',
                'kms:ReEncryptTo',
                'kms:GenerateDataKey',
                'kms:GenerateDataKeyWithoutPlaintext',
                'kms:DescribeKey'
              ],
              resources: [props.infrastructure.kmsKey.keyArn]
            }),
            new iam.PolicyStatement({
              effect: iam.Effect.ALLOW,
              actions: [
                'logs:CreateLogStream',
                'logs:PutLogEvents',
                'logs:DescribeLogGroups',
                'logs:DescribeLogStreams'
              ],
              resources: [
                `arn:aws:logs:${Stack.of(this).region}:${Stack.of(this).account}:log-group:/aws/lambda/TAK-${props.contextConfig.stackName}-AuthInfra-update-ldap-token*`
              ]
            })
          ]
        })
      }
    });

    // Create the Lambda function
    this.lambdaFunction = new lambda.Function(this, 'Function', {
      functionName: `TAK-${props.contextConfig.stackName}-AuthInfra-update-ldap-token`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      role: lambdaRole,
      timeout: Duration.minutes(15), // Retry logic and the blueprint applies
      logGroup: logGroup,
      environment: {
        NODE_OPTIONS: '--enable-source-maps',
        // Retry configuration (can be overridden via environment)
        MAX_RETRIES: '5',
        BASE_DELAY_MS: '1000',
        MAX_DELAY_MS: '30000',
        BACKOFF_MULTIPLIER: '2'
      },
      code: lambda.Code.fromInline(`
const { SecretsManagerClient, GetSecretValueCommand, PutSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const secretsManager = new SecretsManagerClient({});

// Retry configuration from environment variables with defaults
const RETRY_CONFIG = {
    maxRetries: parseInt(process.env.MAX_RETRIES || '5'),
    baseDelayMs: parseInt(process.env.BASE_DELAY_MS || '1000'),
    maxDelayMs: parseInt(process.env.MAX_DELAY_MS || '30000'),
    backoffMultiplier: parseFloat(process.env.BACKOFF_MULTIPLIER || '2')
};

// Error categorization with codes and remediation suggestions
const ERROR_CATEGORIES = {
    NETWORK: {
        code: 'NET001',
        category: 'NETWORK_CONNECTIVITY',
        suggestion: 'Check security groups, VPC configuration, and network connectivity to Authentik host'
    },
    AUTH: {
        code: 'AUTH001',
        category: 'AUTHENTICATION_FAILED',
        suggestion: 'Verify admin token exists in Secrets Manager and has correct permissions in Authentik'
    },
    CONFIG: {
        code: 'CFG001',
        category: 'CONFIGURATION_ERROR',
        suggestion: 'Check LDAP outpost configuration in Authentik and verify outpost name matches'
    },
    SERVICE: {
        code: 'SVC001',
        category: 'SERVICE_UNAVAILABLE',
        suggestion: 'Authentik service may not be ready. Check ECS service health and wait for full initialization'
    },
    AWS: {
        code: 'AWS001',
        category: 'AWS_SERVICE_ERROR',
        suggestion: 'Check IAM permissions for Secrets Manager and KMS key access'
    },
    TIMEOUT: {
        code: 'TMO001',
        category: 'OPERATION_TIMEOUT',
        suggestion: 'Operation timed out. Check network latency and Authentik service responsiveness'
    }
};

// Enhanced error classification function
function classifyError(error, context = {}) {
    const errorMessage = error.message.toLowerCase();
    const errorType = error.constructor.name;
    
    // Network-related errors
    if (errorMessage.includes('timeout') || errorMessage.includes('econnrefused') || 
        errorMessage.includes('enotfound') || errorMessage.includes('network')) {
        return {
            ...ERROR_CATEGORIES.NETWORK,
            details: 'Network error: ' + error.message,
            context: { errorType, ...context }
        };
    }
    
    // Authentication errors
    if (errorMessage.includes('unauthorized') || errorMessage.includes('forbidden') ||
        errorMessage.includes('invalid token') || errorMessage.includes('authentication')) {
        return {
            ...ERROR_CATEGORIES.AUTH,
            details: 'Authentication error: ' + error.message,
            context: { errorType, ...context }
        };
    }
    
    // Configuration errors
    if (errorMessage.includes('outpost') && errorMessage.includes('not found') ||
        errorMessage.includes('token identifier') || errorMessage.includes('configuration')) {
        return {
            ...ERROR_CATEGORIES.CONFIG,
            details: 'Configuration error: ' + error.message,
            context: { errorType, ...context }
        };
    }
    
    // Service availability errors
    if (errorMessage.includes('500') || errorMessage.includes('503') ||
        errorMessage.includes('service unavailable') || errorMessage.includes('server error')) {
        return {
            ...ERROR_CATEGORIES.SERVICE,
            details: 'Service error: ' + error.message,
            context: { errorType, ...context }
        };
    }
    
    // AWS service errors
    if (errorMessage.includes('secretsmanager') || errorMessage.includes('kms') ||
        errorMessage.includes('access denied') || errorType.includes('AWS')) {
        return {
            ...ERROR_CATEGORIES.AWS,
            details: 'AWS service error: ' + error.message,
            context: { errorType, ...context }
        };
    }
    
    // Timeout errors
    if (errorMessage.includes('timeout') || errorMessage.includes('timed out')) {
        return {
            ...ERROR_CATEGORIES.TIMEOUT,
            details: 'Timeout error: ' + error.message,
            context: { errorType, ...context }
        };
    }
    
    // Default to service error for unclassified errors
    return {
        ...ERROR_CATEGORIES.SERVICE,
        details: 'Unclassified error: ' + error.message,
        context: { errorType, ...context }
    };
}

// Enhanced logging utility
function logWithTimestamp(level, message, details = {}) {
    const timestamp = new Date().toISOString();
    const logEntry = {
        timestamp,
        level: level.toUpperCase(),
        message,
        ...details
    };
    console.log(JSON.stringify(logEntry));
}

// Sleep utility for retry delays
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Calculate exponential backoff delay
function calculateDelay(attempt) {
    const delay = Math.min(
        RETRY_CONFIG.baseDelayMs * Math.pow(RETRY_CONFIG.backoffMultiplier, attempt),
        RETRY_CONFIG.maxDelayMs
    );
    // Add jitter to prevent thundering herd
    return delay + Math.random() * 1000;
}

// Retry wrapper with exponential backoff
async function withRetry(operation, operationName, context = {}) {
    let lastError;
    
    for (let attempt = 0; attempt <= RETRY_CONFIG.maxRetries; attempt++) {
        try {
            logWithTimestamp('info', \`Attempting \${operationName}\`, {
                attempt: attempt + 1,
                maxRetries: RETRY_CONFIG.maxRetries + 1,
                ...context
            });
            
            const result = await operation();
            
            if (attempt > 0) {
                logWithTimestamp('info', \`\${operationName} succeeded after retries\`, {
                    attempt: attempt + 1,
                    ...context
                });
            }
            
            return result;
        } catch (error) {
            lastError = error;
            
            logWithTimestamp('warn', \`\${operationName} failed\`, {
                attempt: attempt + 1,
                error: error.message,
                errorType: error.constructor.name,
                ...context
            });
            
            if (attempt < RETRY_CONFIG.maxRetries) {
                const delay = calculateDelay(attempt);
                logWithTimestamp('info', \`Retrying \${operationName} after delay\`, {
                    delayMs: Math.round(delay),
                    nextAttempt: attempt + 2,
                    ...context
                });
                await sleep(delay);
            }
        }
    }
    
    logWithTimestamp('error', \`\${operationName} failed after all retries\`, {
        totalAttempts: RETRY_CONFIG.maxRetries + 1,
        finalError: lastError.message,
        errorType: lastError.constructor.name,
        ...context
    });
    
    throw lastError;
}

// Enhanced helper function to send CloudFormation response with structured error data
async function sendResponse(event, context, responseStatus, responseData = {}, physicalResourceId = null, errorInfo = null) {
    let enhancedData = { ...responseData };
    let reason = \`See the details in CloudWatch Log Stream: \${context.logStreamName}\`;
    
    // Add structured error information for failed responses
    if (responseStatus === 'FAILED' && errorInfo) {
        enhancedData = {
            ...responseData,
            ErrorCode: errorInfo.code,
            ErrorCategory: errorInfo.category,
            ErrorDetails: errorInfo.details,
            RemediationSuggestion: errorInfo.suggestion,
            Context: errorInfo.context || {},
            LogStreamName: context.logStreamName
        };
        
        // Create more descriptive reason for CloudFormation
        reason = \`[\${errorInfo.code}] \${errorInfo.category}: \${errorInfo.details}. Suggestion: \${errorInfo.suggestion}. Logs: \${context.logStreamName}\`;
    }
    
    const responseBody = JSON.stringify({
        Status: responseStatus,
        Reason: reason,
        PhysicalResourceId: physicalResourceId || context.logStreamName,
        StackId: event.StackId,
        RequestId: event.RequestId,
        LogicalResourceId: event.LogicalResourceId,
        Data: enhancedData
    });

    const parsedUrl = new URL(event.ResponseURL);
    const options = {
        hostname: parsedUrl.hostname,
        port: 443,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'PUT',
        headers: {
            'content-type': '',
            'content-length': responseBody.length
        }
    };

    return new Promise((resolve, reject) => {
        const request = https.request(options, (response) => {
            logWithTimestamp('info', 'CloudFormation response sent', {
                statusCode: response.statusCode,
                responseStatus
            });
            resolve();
        });
        
        request.on('error', (error) => {
            logWithTimestamp('error', 'Failed to send CloudFormation response', {
                error: error.message
            });
            reject(error);
        });
        
        request.write(responseBody);
        request.end();
    });
}

// Enhanced HTTP client with detailed logging
async function fetchJson(url, options) {
    return new Promise((resolve, reject) => {
        const urlObj = new URL(url);
        const lib = urlObj.protocol === 'https:' ? https : http;
        // Authentik ignores a request body that arrives chunked (no Content-Length) and still answers 200, so a
        // PATCH with a body would change nothing
        const payload = options.body ? JSON.stringify(options.body) : null;
        const requestHeaders = payload
            ? { ...(options.headers || {}), 'Content-Length': Buffer.byteLength(payload) }
            : (options.headers || {});
        logWithTimestamp('debug', 'Making HTTP request', {
            url: url,
            method: options.method || 'GET',
            hasAuth: !!(options.headers && options.headers.Authorization)
        });
        
        const req = lib.request(url, {
            method: options.method || 'GET',
            headers: requestHeaders,
            timeout: 30000 // 30 second timeout
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                logWithTimestamp('debug', 'HTTP response received', {
                    statusCode: res.statusCode,
                    contentLength: data.length,
                    url: url
                });
                
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try {
                        const jsonData = JSON.parse(data);
                        resolve(jsonData);
                    } catch (e) {
                        logWithTimestamp('error', 'Invalid JSON response', {
                            error: e.message,
                            responsePreview: data.substring(0, 200)
                        });
                        reject(new Error(\`Invalid JSON response: \${e.message}\`));
                    }
                } else if (res.statusCode === 404) {
                    // Check if we got HTML instead of JSON (likely hitting wrong endpoint)
                    if (data.includes('<!DOCTYPE html>') || data.includes('<html>')) {
                        reject(new Error(\`API endpoint not found - got HTML page instead of API response. Check Authentik URL and API path.\`));
                    } else {
                        reject(new Error(\`API endpoint not found: \${res.statusCode}, response: \${data.substring(0, 200)}\`));
                    }
                } else {
                    logWithTimestamp('error', 'HTTP error response', {
                        statusCode: res.statusCode,
                        responsePreview: data.substring(0, 500)
                    });
                    reject(new Error(\`HTTP error! status: \${res.statusCode}, response: \${data.substring(0, 200)}\`));
                }
            });
        });
        
        req.on('error', (error) => {
            logWithTimestamp('error', 'HTTP request failed', {
                error: error.message,
                url: url
            });
            reject(error);
        });
        
        req.on('timeout', () => {
            logWithTimestamp('error', 'HTTP request timeout', { url: url });
            req.destroy();
            reject(new Error('Request timeout'));
        });
        
        if (payload) {
            req.write(payload);
        }
        req.end();
    });
}

async function getAdminToken(adminSecretName) {
    logWithTimestamp('info', 'Retrieving admin token from Secrets Manager', {
        secretName: adminSecretName
    });
    
    const command = new GetSecretValueCommand({
        SecretId: adminSecretName
    });
    
    const response = await secretsManager.send(command);
    
    if (!response.SecretString) {
        throw new Error('Admin token secret is empty or invalid');
    }
    
    logWithTimestamp('info', 'Admin token retrieved successfully', {
        tokenLength: response.SecretString.length
    });
    
    return response.SecretString;
}

// Helper function to get or create resource
async function getOrCreate(getUrl, createData, resourceName, headers) {
    try {
        const existing = await fetchJson(getUrl, { method: 'GET', headers });
        if (existing.results && existing.results.length > 0) {
            logWithTimestamp('info', \`\${resourceName} already exists\`, { id: existing.results[0].pk });
            return existing.results[0];
        }
    } catch (error) {
        logWithTimestamp('debug', \`Error checking existing \${resourceName}\`, { error: error.message });
    }
    
    const created = await fetchJson(createData.url, {
        method: 'POST',
        headers,
        body: createData.body
    });
    logWithTimestamp('info', \`\${resourceName} created\`, { id: created.pk });
    return created;
}

// Apply LDAP blueprint once
async function applyLdapBlueprint(authentikHost, adminToken) {
    const headers = {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': \`Bearer \${adminToken}\`
    };

    logWithTimestamp('info', 'Applying LDAP blueprint');
    
    try {
        const blueprints = await fetchJson(\`\${authentikHost}/api/v3/managed/blueprints/?page_size=200\`, { method: 'GET', headers });
        const takLdapBlueprint = blueprints.results.find(bp => bp.path === 'tak/tak-ldap-setup.yaml');
        
        if (takLdapBlueprint) {
            logWithTimestamp('info', \`Found TAK LDAP blueprint, applying\`, { uuid: takLdapBlueprint.pk });
            
            const applyResult = await fetchJson(\`\${authentikHost}/api/v3/managed/blueprints/\${takLdapBlueprint.pk}/apply/\`, {
                method: 'POST',
                headers
            });
            
            logWithTimestamp('info', 'Blueprint applied successfully', {
                blueprintUuid: takLdapBlueprint.pk,
                result: applyResult
            });
        } else {
            logWithTimestamp('warn', 'TAK LDAP blueprint not found in managed blueprints');
        }
    } catch (error) {
        logWithTimestamp('warn', \`Failed to apply blueprint: \${error.message}\`);
    }
}

// Blueprints that carry the login rules, in the order they are applied. Authentik applies a blueprint on its
// own only when it first finds the file or the file changes, and the worker that does it may still be the old
// one while a deployment drains. A setting that comes from the environment (TAK_IP_LOCK_THRESHOLD) changes
// without the file changing. So every deployment applies these again here, once the new tasks are serving,
// and fails when one of them does not apply. The branding blueprint applies tak-flows.yaml first (a required
// meta apply), so it covers both; the cleanup blueprint deletes what the flows no longer use and runs after it.
const TAK_FLOW_BLUEPRINTS = ['tak/tak-ldap-setup.yaml', 'tak/tak-branding-change.yaml', 'tak/tak-cleanup.yaml'];
const BLUEPRINT_FILE_WAIT_MS = 5 * 60 * 1000;
const BLUEPRINT_APPLY_WAIT_MS = 6 * 60 * 1000;
const BLUEPRINT_APPLY_ATTEMPTS = 3;
// Returns the blueprint instance for a file, creating it when Authentik has not registered the file yet
async function findBlueprintInstance(authentikHost, headers, path) {
    const deadline = Date.now() + BLUEPRINT_FILE_WAIT_MS;
    while (true) {
        const list = await fetchJson(authentikHost + '/api/v3/managed/blueprints/?page_size=200', { method: 'GET', headers });
        const existing = list.results.find(bp => bp.path === path);
        if (existing) {
            return existing;
        }
        const available = await fetchJson(authentikHost + '/api/v3/managed/blueprints/available/', { method: 'GET', headers });
        const file = available.find(f => f.path === path);
        if (file) {
            const name = (file.meta && file.meta.name) || path;
            logWithTimestamp('info', 'Creating blueprint instance', { path, name });
            return await fetchJson(authentikHost + '/api/v3/managed/blueprints/', {
                method: 'POST',
                headers,
                body: { name, path, enabled: true, context: {} }
            });
        }
        if (Date.now() > deadline) {
            throw new Error('Blueprint file ' + path + ' is not in the running Authentik image');
        }
        // The file is in the new image only; the old tasks are still answering
        logWithTimestamp('info', 'Blueprint file not available yet, waiting', { path });
        await sleep(15000);
    }
}
// Applies one blueprint and waits for the result. The apply API call only queues the task.
async function applyTakBlueprint(authentikHost, headers, path) {
    const instance = await findBlueprintInstance(authentikHost, headers, path);
    const before = instance.last_applied;
    await fetchJson(authentikHost + '/api/v3/managed/blueprints/' + instance.pk + '/apply/', { method: 'POST', headers });
    const deadline = Date.now() + BLUEPRINT_APPLY_WAIT_MS;
    while (Date.now() < deadline) {
        await sleep(5000);
        const current = await fetchJson(authentikHost + '/api/v3/managed/blueprints/' + instance.pk + '/', { method: 'GET', headers });
        if (current.last_applied !== before) {
            if (current.status !== 'successful') {
                throw new Error('Blueprint ' + path + ' applied with status ' + current.status);
            }
            logWithTimestamp('info', 'Blueprint applied', { path, status: current.status, lastApplied: current.last_applied });
            return;
        }
    }
    throw new Error('Blueprint ' + path + ' was not applied within ' + (BLUEPRINT_APPLY_WAIT_MS / 1000) + ' seconds');
}
async function applyTakFlowBlueprints(authentikHost, adminToken) {
    const headers = {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + adminToken
    };
    for (const path of TAK_FLOW_BLUEPRINTS) {
        let lastError;
        for (let attempt = 1; attempt <= BLUEPRINT_APPLY_ATTEMPTS; attempt++) {
            try {
                await applyTakBlueprint(authentikHost, headers, path);
                lastError = undefined;
                break;
            } catch (error) {
                lastError = error;
                logWithTimestamp('warn', 'Blueprint apply failed', { path, attempt, error: error.message });
                if (attempt < BLUEPRINT_APPLY_ATTEMPTS) {
                    // a blueprint that Authentik applies at the same time can fail on a database deadlock
                    await sleep(20000);
                }
            }
        }
        if (lastError) {
            throw lastError;
        }
    }
}
// Tenant settings (System > Settings) that the stack configures. Blueprints cannot manage them. A setting that is
// not in the body is not touched. The response is compared with the request, so a setting that Authentik did not
// take fails the deployment instead of staying as it was.
async function applyTenantSettings(authentikHost, adminToken, settings) {
    const keys = Object.keys(settings || {});
    if (keys.length === 0) {
        logWithTimestamp('info', 'No tenant settings configured, leaving them as they are');
        return;
    }
    const headers = {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + adminToken
    };
    const updated = await fetchJson(authentikHost + '/api/v3/admin/settings/', { method: 'PATCH', headers, body: settings });
    for (const key of keys) {
        if (JSON.stringify(updated[key]) !== JSON.stringify(settings[key])) {
            throw new Error('Tenant setting ' + key + ' is ' + JSON.stringify(updated[key]) + ' after the update, expected ' + JSON.stringify(settings[key]));
        }
    }
    logWithTimestamp('info', 'Tenant settings applied', { settings: keys.join(', ') });
}
// Trigger LDAP blueprint to create outpost and service account
async function triggerLdapBlueprint(authentikHost, adminToken) {
    const headers = {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': \`Bearer \${adminToken}\`
    };

    const maxWaitTime = 10 * 60 * 1000; // 10 minutes
    const startTime = Date.now();
    let attempt = 0;
    const maxAttempts = 20;
    let blueprintInstanceUuid = null;

    logWithTimestamp('info', 'Ensuring LDAP service account exists');

    while (Date.now() - startTime < maxWaitTime && attempt < maxAttempts) {
        attempt++;
        const backoffDelay = Math.min(1000 * Math.pow(2, attempt - 1), 30000); // Cap at 30s
        
        logWithTimestamp('info', \`Checking for LDAP service account (attempt \${attempt}/\${maxAttempts})\`);
        
        try {
            // Check if LDAP service account exists
            const users = await fetchJson(\`\${authentikHost}/api/v3/core/users/?username__iexact=ldapservice\`, { method: 'GET', headers });
            
            if (users.results && users.results.length > 0) {
                logWithTimestamp('info', 'LDAP service account found successfully');
                return;
            }
            
            logWithTimestamp('info', 'LDAP service account not found, will trigger blueprint');
            
            // Service account missing, find and trigger blueprint
            if (!blueprintInstanceUuid) {
                try {
                    const blueprints = await fetchJson(\`\${authentikHost}/api/v3/managed/blueprints/?page_size=200\`, { method: 'GET', headers });
                    const takLdapBlueprint = blueprints.results.find(bp => bp.path === 'tak/tak-ldap-setup.yaml');
                    if (takLdapBlueprint) {
                        blueprintInstanceUuid = takLdapBlueprint.pk;
                        logWithTimestamp('info', \`Found TAK LDAP blueprint with UUID: \${blueprintInstanceUuid}\`);
                    } else {
                        logWithTimestamp('warn', 'TAK LDAP blueprint not found in managed blueprints');
                    }
                } catch (blueprintFindError) {
                    logWithTimestamp('warn', \`Failed to find TAK LDAP blueprint: \${blueprintFindError.message}\`);
                }
            }
            
            if (blueprintInstanceUuid) {
                logWithTimestamp('info', \`LDAP service account missing, triggering blueprint (attempt \${attempt})\`);
                
                try {
                    const applyResult = await fetchJson(\`\${authentikHost}/api/v3/managed/blueprints/\${blueprintInstanceUuid}/apply/\`, {
                        method: 'POST',
                        headers
                    });
                    
                    logWithTimestamp('info', 'Blueprint apply triggered successfully', {
                        blueprintUuid: blueprintInstanceUuid,
                        result: applyResult
                    });
                    
                } catch (blueprintError) {
                    logWithTimestamp('warn', \`Failed to trigger blueprint: \${blueprintError.message}\`);
                }
            } else {
                logWithTimestamp('warn', 'Cannot trigger blueprint - blueprint UUID not found');
            }
            
            logWithTimestamp('info', \`Waiting \${backoffDelay}ms before next check...\`);
            
        } catch (error) {
            logWithTimestamp('warn', \`Error checking LDAP service account: \${error.message}\`);
        }
        
        // Wait before next attempt
        await new Promise(resolve => setTimeout(resolve, backoffDelay));
    }
    
    // Final check to provide detailed error message
    try {
        const users = await fetchJson(\`\${authentikHost}/api/v3/core/users/?username__iexact=ldapservice\`, { method: 'GET', headers });
        if (!users.results || users.results.length === 0) {
            const errorMsg = blueprintInstanceUuid 
                ? \`LDAP service account (ldapservice) not found after \${maxAttempts} attempts over 10 minutes. Blueprint UUID: \${blueprintInstanceUuid}. Check Authentik logs for blueprint execution errors.\`
                : \`LDAP service account (ldapservice) not found after \${maxAttempts} attempts over 10 minutes. TAK LDAP blueprint was never found in managed blueprints. Check blueprint installation and Authentik startup.\`;
            throw new Error(errorMsg);
        }
    } catch (error) {
        throw new Error(\`Failed to verify LDAP service account after timeout: \${error.message}\`);
    }
}

async function retrieveToken(authentikHost, authentikApiToken, outpostName, baseDn) {
    outpostName = outpostName || 'LDAP';
    
    logWithTimestamp('info', 'Starting token retrieval process', {
        authentikHost,
        outpostName
    });
    
    // Validate Authentik host URL
    if (!authentikHost || !authentikHost.startsWith('http')) {
        throw new Error(\`Invalid Authentik host URL: \${authentikHost}\`);
    }
    
    // Always apply blueprint first to ensure LDAP setup is current
    await applyLdapBlueprint(authentikHost, authentikApiToken);
    
    // First, try to get existing outpost instances (like original working code)
    let outpost;
    try {
        const outpostInstances = await fetchJson(\`\${authentikHost}/api/v3/outposts/instances/?name__iexact=\${outpostName}\`, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'Authorization': \`Bearer \${authentikApiToken}\`
            }
        });
        
        if (outpostInstances.results && outpostInstances.results.length > 0 && outpostInstances.pagination?.count > 0) {
            // Found running instance, use it directly
            outpost = outpostInstances.results[0];
        } else {
            logWithTimestamp('info', 'No LDAP outpost instances found');
        }
        
        if (!outpost) {
            logWithTimestamp('info', 'Outpost not found, triggering blueprint');
            await triggerLdapBlueprint(authentikHost, authentikApiToken);
            
            // Try again after ensuring service account exists
            const outpostInstances = await fetchJson(\`\${authentikHost}/api/v3/outposts/instances/?name__iexact=LDAP\`, {
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    'Authorization': \`Bearer \${authentikApiToken}\`
                }
            });
            outpost = outpostInstances.results?.[0];
            
            if (!outpost) {
                throw new Error('LDAP outpost not found even after ensuring service account exists');
            }
        }
    } catch (error) {
        logWithTimestamp('info', 'Error checking outpost, triggering blueprint', { error: error.message });
        await triggerLdapBlueprint(authentikHost, authentikApiToken);
        
        // Try again after ensuring service account exists
        const outpostInstances = await fetchJson(\`\${authentikHost}/api/v3/outposts/instances/?name__iexact=LDAP\`, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'Authorization': \`Bearer \${authentikApiToken}\`
            }
        });
        outpost = outpostInstances.results?.[0];
        
        if (!outpost) {
            throw new Error('LDAP outpost not found even after ensuring service account exists');
        }
    }

    // Get the token (with retry for token_identifier)
    if (!outpost.token_identifier) {
        // Refresh outpost data to get token_identifier
        const refreshedOutpost = await fetchJson(\`\${authentikHost}/api/v3/outposts/instances/\${outpost.pk}/\`, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'Authorization': \`Bearer \${authentikApiToken}\`
            }
        });
        outpost = refreshedOutpost;
    }
    
    if (!outpost.token_identifier) {
        throw new Error('Outpost token_identifier not available');
    }

    const tokenUrl = \`\${authentikHost}/api/v3/core/tokens/\${outpost.token_identifier}/view_key/\`;
    const tokenResult = await fetchJson(tokenUrl, {
        method: 'GET',
        headers: {
            'Accept': 'application/json',
            'Authorization': \`Bearer \${authentikApiToken}\`
        }
    });

    if (!tokenResult.key) {
        throw new Error('Token not found in response');
    }

    logWithTimestamp('info', 'Token retrieved successfully', {
        tokenLength: tokenResult.key.length
    });

    return tokenResult.key;
}

async function putLDAPSecret(secretName, secretValue) {
    logWithTimestamp('info', 'Updating LDAP token secret', {
        secretName,
        tokenLength: secretValue.length
    });
    
    const command = new PutSecretValueCommand({
        SecretId: secretName,
        SecretString: secretValue
    });
    
    await secretsManager.send(command);
    
    logWithTimestamp('info', 'LDAP token secret updated successfully', {
        secretName
    });
}

exports.handler = async (event, context) => {
    const startTime = Date.now();
    
    logWithTimestamp('info', 'Lambda function started', {
        requestId: context.awsRequestId,
        functionName: context.functionName,
        remainingTimeMs: context.getRemainingTimeInMillis()
    });
    
    logWithTimestamp('debug', 'Received event', {
        event: JSON.stringify(event, null, 2)
    });
    
    const { RequestType, ResourceProperties } = event;
    const { 
        Environment, 
        AuthentikHost, 
        OutpostName,
        AdminSecretName,
        LDAPSecretName,
        BaseDN
    } = ResourceProperties;
    
    try {
        if (RequestType === 'Create' || RequestType === 'Update') {
            logWithTimestamp('info', 'Processing LDAP token retrieval', {
                requestType: RequestType,
                environment: Environment,
                authentikHost: AuthentikHost,
                outpostName: OutpostName,
                adminSecretName: AdminSecretName,
                ldapSecretName: LDAPSecretName
            });
            
            // Get the admin token from AWS Secrets Manager with retry
            const adminToken = await withRetry(
                () => getAdminToken(AdminSecretName),
                'getAdminToken',
                { secretName: AdminSecretName }
            );
            
            // Create LDAP configuration and retrieve token
            const ldapToken = await withRetry(
                () => retrieveToken(AuthentikHost, adminToken, OutpostName, ResourceProperties.BaseDN || 'DC=example,DC=com'),
                'retrieveToken',
                { authentikHost: AuthentikHost, outpostName: OutpostName }
            );
            
            // Store the LDAP token back in AWS Secrets Manager with retry
            await withRetry(
                () => putLDAPSecret(LDAPSecretName, ldapToken),
                'putLDAPSecret',
                { secretName: LDAPSecretName }
            );
            // Apply the login flow blueprints again, so a deployment always ends with them in place
            await applyTakFlowBlueprints(AuthentikHost, adminToken);

            // Then the tenant settings that blueprints cannot carry
            await withRetry(
                () => applyTenantSettings(AuthentikHost, adminToken, JSON.parse(ResourceProperties.TenantSettings || '{}')),
                'applyTenantSettings',
                { authentikHost: AuthentikHost }
            );
            
            const executionTime = Date.now() - startTime;
            
            logWithTimestamp('info', 'LDAP token retrieval completed successfully', {
                executionTimeMs: executionTime,
                tokenLength: ldapToken.length
            });
            
            await sendResponse(event, context, 'SUCCESS', {
                Message: 'LDAP token retrieved and updated successfully',
                ExecutionTimeMs: executionTime,
                TokenLength: ldapToken.length,
                LDAPTokenPrefix: ldapToken.substring(0, 10) + '...'
            });
        } else if (RequestType === 'Delete') {
            logWithTimestamp('info', 'Processing delete request', {
                requestType: RequestType
            });
            
            await sendResponse(event, context, 'SUCCESS', {
                Message: 'Delete completed - no action needed for LDAP token retrieval'
            });
        }
    } catch (error) {
        const executionTime = Date.now() - startTime;
        
        logWithTimestamp('error', 'Lambda function failed', {
            error: error.message,
            errorType: error.constructor.name,
            stack: error.stack,
            executionTimeMs: executionTime,
            remainingTimeMs: context.getRemainingTimeInMillis()
        });
        
        // Classify the error and create structured error information
        const errorInfo = classifyError(error, {
            environment: ResourceProperties.Environment,
            authentikHost: ResourceProperties.AuthentikHost,
            outpostName: ResourceProperties.OutpostName,
            executionTimeMs: executionTime,
            remainingTimeMs: context.getRemainingTimeInMillis()
        });
        
        await sendResponse(event, context, 'FAILED', {
            Message: error.message,
            ErrorType: error.constructor.name,
            ExecutionTimeMs: executionTime
        }, null, errorInfo);
    }
};
      `)
    });

    // Create the custom resource provider
    const provider = lambda.Function.fromFunctionArn(this, 'Provider', this.lambdaFunction.functionArn);

    // Create the custom resource
    this.customResource = new CustomResource(this, 'Resource', {
      serviceToken: this.lambdaFunction.functionArn,
      properties: {
        Environment: props.environment,
        AuthentikHost: props.application.authentikHost,
        OutpostName: props.token.outpostName || 'LDAP',
        AdminSecretName: props.token.adminTokenSecret.secretName,
        LDAPSecretName: props.token.ldapTokenSecret.secretName,
        BaseDN: props.contextConfig.authentik?.ldapBaseDn || 'DC=example,DC=com',
        // JSON, because CloudFormation turns booleans and numbers in custom resource properties into strings
        TenantSettings: JSON.stringify(props.application.tenantSettings ?? {}),
        // Add a timestamp to force updates on every deployment
        UpdateTimestamp: Date.now().toString()
      }
    });

    // Add dependency to ensure the custom resource runs after the secrets are created
    this.customResource.node.addDependency(props.token.adminTokenSecret);
    this.customResource.node.addDependency(props.token.ldapTokenSecret);
    
    // Instead of adding direct dependencies on ECS services, which can create circular dependencies,
    // we'll rely on the CloudFormation dependency chain through the secrets
    // The ECS services already depend on the secrets, and we depend on the secrets too
    // This breaks the circular dependency while maintaining the correct execution order
  }
}
