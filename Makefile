.PHONY: alerts

alerts:
	cd alerting && tsc && node alert.js
