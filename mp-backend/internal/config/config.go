package config

import (
	"fmt"
	"os"
	"strconv"

	"github.com/joho/godotenv"
)

type Config struct {
	MP_CRM_URL     string
	DB_HOST        string
	DB_PORT        string
	DB_USER        string
	DB_PASSWORD    string
	DB_NAME        string
	POSTGRES_PORT  int
	REDIS_PORT     int
	REDIS_PASSWORD string
}

func Load(path string) (Config, error) {
	err := godotenv.Load(path)
	if err != nil {
		return Config{}, fmt.Errorf("прочитать .env: %w", err)
	}

	postgresPort, err := strconv.Atoi(os.Getenv("POSTGRES_PORT"))
	if err != nil {
		return Config{}, fmt.Errorf("POSTGRES_PORT должен быть целым числом: %w", err)
	}

	redisPort, err := strconv.Atoi(os.Getenv("REDIS_PORT"))
	if err != nil {
		return Config{}, fmt.Errorf("REDIS_PORT должен быть целым числом: %w", err)
	}

	return Config{
		MP_CRM_URL:     os.Getenv("MP_CRM_URL"),
		DB_HOST:        os.Getenv("DB_HOST"),
		DB_PORT:        os.Getenv("DB_PORT"),
		DB_USER:        os.Getenv("DB_USER"),
		DB_PASSWORD:    os.Getenv("DB_PASSWORD"),
		DB_NAME:        os.Getenv("DB_NAME"),
		POSTGRES_PORT:  postgresPort,
		REDIS_PORT:     redisPort,
		REDIS_PASSWORD: os.Getenv("REDIS_PASSWORD"),
	}, nil
}
