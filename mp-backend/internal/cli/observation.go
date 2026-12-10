package cli

import (
	"context"
	"errors"
)

// Observation follows host-owned output while a shutdown command is pending.
// Queues are byte-bounded. Network writes happen in the observing request, so
// component teardown can continue after that client stalls or disconnects.
type Observation struct {
	bus  *CLI
	send emitFrame
	wake chan struct{}
	// Protected by bus.mu. Frames are immutable and can be shared by observers.
	frames   [][]byte
	bytes    int
	overflow bool
}

func (bus *CLI) ObserveShutdown(ctx context.Context) *Observation {
	r, _ := ctx.Value(outputKey{}).(outputRoute)
	o := &Observation{bus: bus, send: r.send, wake: make(chan struct{}, 1)}
	bus.mu.Lock()
	bus.observers[o] = struct{}{}
	bus.mu.Unlock()
	return o
}

func (o *Observation) Close() {
	o.bus.mu.Lock()
	delete(o.bus.observers, o)
	o.bus.mu.Unlock()
}

func (bus *CLI) publishProgress(name, message string, data map[string]any) error {
	bus.mu.Lock()
	observed := len(bus.observers) > 0
	bus.mu.Unlock()
	if !observed {
		return nil
	}
	// Take a snapshot before returning data ownership to the producer.
	frame, err := frameBytes(Event{Type: "event", Event: name, Message: message, Data: data})
	if err != nil {
		return err
	}
	bus.mu.Lock()
	defer bus.mu.Unlock()
	for o := range bus.observers {
		if o.bytes+len(frame) > maxFrame {
			delete(bus.observers, o)
			o.overflow = true
			o.frames = nil
		} else {
			o.frames = append(o.frames, frame)
			o.bytes += len(frame)
		}
		select {
		case o.wake <- struct{}{}:
		default:
		}
	}
	return nil
}

func (o *Observation) next() ([]byte, error) {
	o.bus.mu.Lock()
	defer o.bus.mu.Unlock()
	if o.overflow {
		return nil, &CommandError{Code: "OUTPUT_OVERFLOW", Message: "Shutdown output exceeded the client buffer"}
	}
	if len(o.frames) == 0 {
		return nil, nil
	}
	frame := o.frames[0]
	o.frames[0] = nil
	o.frames = o.frames[1:]
	o.bytes -= len(frame)
	return frame, nil
}

// Forward finishes after all progress preceding done has reached the stream.
func (o *Observation) Forward(ctx context.Context, done <-chan struct{}) error {
	finished := false
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		raw, err := o.next()
		if err != nil {
			return err
		}
		if raw != nil {
			e, err := decodeEvent(raw)
			if err != nil {
				return err
			}
			if o.send == nil {
				return errors.New("shutdown observer has no reply stream")
			}
			if err := o.send(e.Event, e.Message, e.Data); err != nil {
				return err
			}
			continue
		}
		if finished {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-o.wake:
		case <-done:
			finished = true
		}
	}
}
