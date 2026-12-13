FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe

RUN mkdir -p /workspace/node_modules /home/pwuser/.npm \
  && chown -R pwuser:pwuser /workspace /home/pwuser/.npm

USER pwuser
WORKDIR /workspace
