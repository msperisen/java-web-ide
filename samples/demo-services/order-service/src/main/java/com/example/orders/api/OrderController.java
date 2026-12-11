package com.example.orders.api;

import com.example.orders.domain.Order;
import com.example.orders.domain.OrderLine;
import com.example.orders.service.OrderService;
import org.springframework.web.bind.annotation.*;

import java.util.Collection;
import java.util.List;

@RestController
@RequestMapping("/api/orders")
public class OrderController {

    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    public record PlaceOrderRequest(String customerId, List<OrderLine> lines) {}

    @PostMapping
    public Order place(@RequestBody PlaceOrderRequest request) {
        return orderService.placeOrder(request.customerId(), request.lines());
    }

    @GetMapping("/{id}")
    public Order get(@PathVariable String id) {
        return orderService.findOrder(id);
    }

    @GetMapping
    public Collection<Order> list() {
        return orderService.allOrders();
    }

    @DeleteMapping("/{id}")
    public Order cancel(@PathVariable String id) {
        return orderService.cancel(id);
    }
}
