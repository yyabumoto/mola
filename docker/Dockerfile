FROM node:24.23.0-trixie@sha256:7d914ef53d195fe50cf52f47cf5c3db456b81979a83ebee005f89c88ec2a63e6

RUN mkdir -p /workspace/node_modules /home/node/.npm \
  && chown -R node:node /workspace /home/node/.npm

USER node
WORKDIR /workspace
