# In-browser demo: the real dashboard page running against a simulated room.
PORT ?= 8766

.PHONY: demo demo-serve demo-check

demo:            ## build demo/dist/index.html (+ vendored three)
	python3 demo/build.py

demo-serve: demo ## build, then serve demo/dist on localhost:$(PORT)
	cd demo/dist && python3 -m http.server $(PORT) --bind 127.0.0.1

demo-check:      ## headless estimator-accuracy check against the simulated room (Node)
	node demo/check.mjs
