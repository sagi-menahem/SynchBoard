package io.github.sagimenahem.synchboard.config.security;

import static org.mockito.Mockito.mock;
import static org.springframework.security.test.web.servlet.setup.SecurityMockMvcConfigurers.springSecurity;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;
import static org.springframework.test.web.servlet.setup.MockMvcBuilders.webAppContextSetup;

import io.github.sagimenahem.synchboard.config.AppProperties;
import io.github.sagimenahem.synchboard.service.auth.JwtService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.activemq.autoconfigure.ActiveMQAutoConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.health.contributor.Health;
import org.springframework.boot.health.contributor.HealthIndicator;
import org.springframework.boot.hibernate.autoconfigure.HibernateJpaAutoConfiguration;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.jdbc.autoconfigure.JdbcTemplateAutoConfiguration;
import org.springframework.boot.mail.autoconfigure.MailSenderAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.security.authentication.AuthenticationProvider;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.web.context.WebApplicationContext;

/**
 * Verifies that the public health endpoint remains limited to the aggregate status while the rest
 * of Actuator and application routes stay behind the production security chain.
 */
@SpringBootTest(classes = HealthSecurityTest.TestApplication.class, properties = { "app.stomp.broker-port=61616" })
@DisplayName("Actuator health security")
class HealthSecurityTest {

    @Autowired
    private WebApplicationContext webApplicationContext;

    private MockMvc mockMvc;

    @Autowired
    private ControllableHealthIndicator controllableHealthIndicator;

    @BeforeEach
    void resetHealth() {
        mockMvc = webAppContextSetup(webApplicationContext).apply(springSecurity()).build();
        controllableHealthIndicator.setHealth(Health.up().withDetail("testDetail", "must stay hidden").build());
    }

    @Test
    @DisplayName("allows anonymous callers to read only aggregate UP status")
    void anonymousCallerCanReadAggregateUpStatus() throws Exception {
        mockMvc
            .perform(get("/actuator/health"))
            .andExpectAll(status().isOk(), content().json("{\"status\":\"UP\"}", true));
    }

    @Test
    @DisplayName("returns aggregate DOWN status without details")
    void aggregateDownHealthIsServiceUnavailableAndContainsOnlyStatus() throws Exception {
        controllableHealthIndicator.setHealth(Health.down().withDetail("testDetail", "must stay hidden").build());

        mockMvc
            .perform(get("/actuator/health"))
            .andExpectAll(status().isServiceUnavailable(), content().json("{\"status\":\"DOWN\"}", true));
    }

    @Test
    @DisplayName("keeps other actuator endpoints and health subpaths protected")
    void otherActuatorEndpointsAndHealthSubpathsRequireAuthentication() throws Exception {
        mockMvc.perform(get("/actuator/env")).andExpect(status().isForbidden());
        mockMvc.perform(get("/actuator/health/liveness")).andExpect(status().isForbidden());
    }

    @Test
    @DisplayName("does not allow non-GET requests to health")
    void nonGetHealthRequestsRequireAuthentication() throws Exception {
        mockMvc.perform(post("/actuator/health")).andExpect(status().isForbidden());
    }

    @Test
    @DisplayName("keeps normal application APIs protected")
    void normalApplicationApiRequiresAuthentication() throws Exception {
        mockMvc.perform(get("/api/boards")).andExpect(status().isForbidden());
    }

    @SpringBootConfiguration
    @EnableAutoConfiguration(
        exclude = {
            ActiveMQAutoConfiguration.class,
            DataSourceAutoConfiguration.class,
            JdbcTemplateAutoConfiguration.class,
            HibernateJpaAutoConfiguration.class,
            MailSenderAutoConfiguration.class,
        }
    )
    @Import({ SecurityConfig.class, TestBeans.class })
    static class TestApplication {}

    static class TestBeans {

        @Bean
        AppProperties appProperties() {
            AppProperties properties = new AppProperties();
            properties.getSecurity().setAllowedOrigins("http://localhost:5173");
            return properties;
        }

        @Bean
        JwtAuthFilter jwtAuthFilter() {
            return new JwtAuthFilter(mock(JwtService.class), mock(UserDetailsService.class));
        }

        @Bean
        AuthenticationProvider authenticationProvider() {
            return mock(AuthenticationProvider.class);
        }

        @Bean
        OAuth2SuccessHandler oAuth2SuccessHandler() {
            return mock(OAuth2SuccessHandler.class);
        }

        @Bean
        OAuth2FailureHandler oAuth2FailureHandler() {
            return mock(OAuth2FailureHandler.class);
        }

        @Bean
        ControllableHealthIndicator controllableHealthIndicator() {
            return new ControllableHealthIndicator();
        }
    }

    static class ControllableHealthIndicator implements HealthIndicator {

        private volatile Health health = Health.up().build();

        @Override
        public Health health() {
            return health;
        }

        void setHealth(Health health) {
            this.health = health;
        }
    }
}
