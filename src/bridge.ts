import express, { Request, Response, NextFunction } from 'express';
import { Server, ServerResponse, STATUS_CODES } from 'http';
import timeout from 'connect-timeout';
import cors from 'cors';
import qs from 'qs';
import { ILogger } from './types';
import { IBridgeConfig } from './index';
import { IOutboundProvider, IProviderReq } from './provider';
import util from 'util';

import BridgeError from './bridge-error';
import OutboundResponse from './outbound-response';

// closeIdleConnections and closeAllConnections exist from Node 18.2
type ClosableServer = Server & {
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
};

export interface ICloseOptions {
  // (Optional) Milliseconds to wait for in-flight requests before closing every
  // remaining connection. By default close() waits for them to finish.
  forceCloseAfterMs?: number;
}

class CoronadoBridge {
  private outboundProvider: IOutboundProvider;
  private config: IBridgeConfig;
  private logger?: ILogger;
  private servers: Array<ClosableServer>;
  // Set by close(); responses sent after that ask the client to close the connection
  private closing: boolean = false;
  // Responses not yet finished, so close() can mark them to end their connection
  private activeResponses: Set<ServerResponse> = new Set();
  private corsOptions?: object;
  private requestTimeoutMs?: number;

  /**
   * constructor
   * This function configures and starts CoronadoBridge.
   * 1. Instantiates the OutboundProvider
   * 2. Starts Express
   * @params config: IBridgeConfig
   * @returns - None
   **/
  constructor(config: IBridgeConfig) {
    this.config = config;
    this.logger = config.logger;
    this.servers = [];
    this.corsOptions = config.corsOptions;
    this.requestTimeoutMs = config.requestTimeoutMs;
    // 1. Instantiates the OutboundProvider
    this.outboundProvider = config.outboundProvider;
    // 2. Starts Express
    this.setupExpress();
  }

  /**
   * setupExpress
   * This function creates express servers on the given ports.
   * 1. Create an express server for each port in the config
   * 2. Sets up a generic server route that takes in all requests
   * @returns - None
   **/
  setupExpress() {
    this.logger?.info(`CoronadoBridge - setupExpress - starting setup`);
    let ports = this.config.ports || [3000];
    // 1. Create an express server for each port in the config
    ports.forEach((port: number) => {
      let app = express();
      // Parse query strings exactly as Express 4.22 did (qs, "extended": a[b]=1 -> { a: { b: '1' } }).
      // Express 5 defaults to "simple", and its "extended" drops arrayLimit back to 20.
      app.set('query parser', (str: string) =>
        qs.parse(str, { allowPrototypes: true, arrayLimit: 1000 })
      );
      // Track responses so close() can end keep-alive connections after their
      // last response instead of waiting for the keep-alive timeout.
      app.use((req, res, next) => {
        if (this.closing) {
          res.setHeader('Connection', 'close');
        } else {
          this.activeResponses.add(res);
          const forget = () => this.activeResponses.delete(res);
          res.on('finish', forget);
          res.on('close', forget);
        }
        next();
      });
      // Add body parsing middleware (the one used is determined by the
      // request content-type header.
      // Express Middleware are explained here: https://expressjs.com/en/4x/api.html#express.urlencoded
      // TODO: Some of the middleware choices might require passing additional
      //  options. These could be exposed in IBridgeConfig if needed. For now,
      //  these are all set to defaults per the docs.
      app.use(express.json(this.config.jsonParsingOptions)); // content-type: application/json
      app.use(express.text()); // content-type: text/plain
      // Notice we support the IBridgeConfig passing in cors options
      app.use(cors(this.corsOptions));
      // 2. Sets up a generic server route
      app.all(
        // Takes all paths. A regular expression without capture groups, so the
        // router does not decode the path itself; the handler below does it the
        // way Express 4 did.
        /.*/,
        // Times out per the Coronado Config or defaults to 30s
        timeout(this.requestTimeoutMs?.toString() || '30s'),
        // Defines our handler
        (req, res, next) => {
          // Disregard HTTP requests that are *not* GET, POST, PUT, DELETE
          if (['GET', 'POST', 'PUT', 'DELETE'].indexOf(req.method) < 0) {
            this.logger?.info(
              `CoronadoBridge - request received with method ${req.method} -> will not pass to provider`
            );
            // OPTION still needs to be handled by cors. So we have to give this
            // to next() which is really the right way to handle this anyway
            next();
            return;
          }
          // Express 4 decoded the whole matched path before splitting it into params,
          // so an encoded slash (%2F) splits too. Express 5 decodes each segment, so
          // rebuild params from the raw path the way Express 4 did.
          let decodedPath: string;
          try {
            decodedPath = decodeURIComponent(req.path);
          } catch (e) {
            const err: any = new Error(`Failed to decode param '${req.path}'`);
            err.status = err.statusCode = 400;
            next(err);
            return;
          }
          this.logger?.info(
            `CoronadoBridge - request received on port:${port} -> passing message to outboundProvider`
          );
          // Merge request body/query into one object for the message and add any passed params.
          // Note: Query properties override body properties (example URL: /?exchange=test&topic=coolfactor1)
          let providerReq: IProviderReq = {
            method: req.method,
            // Express 4 set req.body to {} when there was no body to parse; Express 5 leaves it undefined
            body: req.body === undefined ? {} : req.body,
            query: req.query,
            headers: req.headers,
            // params will be set below...
          };
          // This is basically parsing out what comes in like this:
          //   "/param1/param2/param3/param4"
          // Into:
          //   ["param1", "param2", "param3", "param4"]
          const paramsArray = decodedPath.split('/');
          paramsArray.shift(); // The first item is always empty (leading slash) so lets remove it.
          // Now set it to our object
          providerReq.params = paramsArray;
          this.outboundProvider
            .handler(providerReq)
            .then((handlerResponse) => {
              if (res.headersSent) {
                this.logger?.error(`CoronadoBridge - handler resolved after response already sent (possible timeout); discarding response`);
                return;
              }
              this.logger?.info(`CoronadoBridge - handler processed message`); // Inspect the received handlerResponse to see if we have the structured class
              // OutboundResponse. If we do, we treat that special.
              if (handlerResponse instanceof OutboundResponse) {
                this.logger?.debug(
                  `CoronadoBridge - received an OutboundResponse <IProviderRes>. Will respond per that object.`
                );
                this.logger?.trace(
                  `CoronadoBridge - OutboundResponse: ${util.inspect(
                    handlerResponse
                  )}`
                );

                if (handlerResponse.headers) {
                  const headerKeys = Object.keys(handlerResponse.headers);
                  headerKeys.forEach((key, index) => {
                    // @ts-ignore
                    res.header(key, handlerResponse.headers[key]);
                  });
                }
                this.sendResponse(res, handlerResponse.status, handlerResponse.body);
              } else {
                // it's not our ObjectResponse, so just default to a simple output
                this.logger?.debug(
                  `CoronadoBridge - received a generic object. Auto-responding with HTTP=200 and the object.`
                );
                this.logger?.info(
                  `CoronadoBridge - Check your HTTP CLIENT for the response!`
                );
                this.sendResponse(res, 200, handlerResponse);
              }
            })
            .catch((error) => {
              if (res.headersSent) {
                this.logger?.error(`CoronadoBridge - handler rejected after response already sent (possible timeout); discarding error: ${error}`);
                return;
              }
              if (error instanceof BridgeError) {
                this.logger?.error(
                  `CoronadoBridge - handler error ${error.status} - ${error.message}`
                );
                this.sendResponse(res, error.status, {
                  // Just send out the error object
                  error: {
                    status: error.status,
                    message: error.message,
                    name: error.name,
                  },
                });
              } else {
                this.logger?.error(`CoronadoBridge - handler error ${error}`);
                this.sendResponse(res, 500, {
                  message: error,
                });
              }
            });
        }
      );
      // Setup a default error handler (this should be LAST in the app.use chain!)
      app.use((err: any, req: Request, res: Response, next: NextFunction) => {
        // On error, check to see what we can do
        this.logger?.error(`CoronadoBridge Error: ${err.message}`);
        // Check for some expected errors
        if (err.code === 'ETIMEDOUT') {
          // It's a timeout, so respond with client timeout
          res.status(408).send(err.message);
        } else {
          // It's something else, so we return server-error and the verbose message
          res.status(500).send(err.message);
        }
      });

      // With all the express setup one, let's tart the server
      const server = app.listen(port, () => {
        this.logger?.info(`CoronadoBridge - started express server on ${port}`);
      });

      this.servers.push(server);
    });

    // Log
    this.logger?.info(`CoronadoBridge - setupExpress - setup complete`);
  }

  /**
   * sendResponse
   * Sends a provider result the way Express 4 did:
   * - Express 4 res.status() only set statusCode, so an invalid status fails
   *   when Node writes the response (ERR_HTTP_INVALID_STATUS_CODE).
   *   Express 5 res.status() throws its own error first.
   * - Express 4 res.send(number) used the number as the status code and sent
   *   its status text. Express 5 sends the number as a JSON body.
   **/
  private sendResponse(res: Response, status: any, body: any) {
    res.statusCode = status;
    if (typeof body === 'number') {
      if (!res.get('Content-Type')) res.type('txt');
      res.statusCode = body;
      body = STATUS_CODES[body];
    }
    res.send(body);
  }

  /**
   * close
   * Stops every server and calls closedCb once all of them are closed.
   * In-flight requests are allowed to finish; their connections, and idle
   * keep-alive connections, are then closed instead of waiting for the
   * keep-alive timeout.
   * @param closedCb - (Optional) called once every server is closed
   * @param options - (Optional) ICloseOptions
   * @returns - None
   **/
  close(closedCb?: () => any, options: ICloseOptions = {}) {
    this.closing = true;
    // In-flight requests: ask the client to drop the connection after the response
    this.activeResponses.forEach((res) => {
      if (!res.headersSent) res.setHeader('Connection', 'close');
    });

    let remaining = this.servers.length;
    if (remaining === 0) {
      // Nothing to close (no ports): still let the caller continue
      if (closedCb) process.nextTick(closedCb);
      return;
    }

    let forceTimer: NodeJS.Timeout | undefined;
    if (options.forceCloseAfterMs !== undefined) {
      forceTimer = setTimeout(() => {
        this.logger?.info(
          `CoronadoBridge - Closing remaining connections after ${options.forceCloseAfterMs}ms`
        );
        this.servers.forEach((server) => server.closeAllConnections?.());
      }, options.forceCloseAfterMs);
      forceTimer.unref();
    }

    this.servers.forEach((server, index) => {
      server.close(() => {
        this.logger?.info(`CoronadoBridge - Closed server ${index}`);
        // Call closedCb on the last one
        remaining--;
        if (remaining === 0) {
          if (forceTimer) clearTimeout(forceTimer);
          if (closedCb) closedCb();
        }
      });
      // Close keep-alive connections that are idle right now
      server.closeIdleConnections?.();
    });
  }
}

export default CoronadoBridge;
