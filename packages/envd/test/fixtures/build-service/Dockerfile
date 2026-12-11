FROM alpine:3.20
COPY handler.sh /handler.sh
EXPOSE 8080
CMD ["nc", "-lk", "-p", "8080", "-e", "/handler.sh"]
